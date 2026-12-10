'use strict'

const assert = require('node:assert/strict')

const { channel, tracingChannel } = require('dc-polyfill')
const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

const { storage } = require('../../../../datadog-core')
const { AIGuardAbortError, AIGuardClientError } = require('../../../src/aiguard/errors')
const { SOURCE_AUTO } = require('../../../src/aiguard/tags')

const callToolInterceptChannel = channel('dd-trace:mcp:callTool:intercept')
const listToolsResultChannel = channel('dd-trace:mcp:listTools:result')
// The start channels that the rewriter adds to the MCP server classes of @openai/agents-core.
const agentsMcpServerCallChannels = ['MCPServerStdio', 'MCPServerStreamableHttp', 'MCPServerSSE'].flatMap(className => {
  return ['callTool', 'callToolResult'].map(method => {
    return tracingChannel(`orchestrion:@openai/agents-core:${className}_${method}`).start
  })
})
const chatCompletionsInterceptChannel = channel('dd-trace:openai:chat.completions:intercept')
const responsesInterceptChannel = channel('dd-trace:openai:responses:intercept')

const legacyStorage = storage('legacy')

const MCP_OPTS = { block: true, source: SOURCE_AUTO, integration: 'mcp' }
const OPENAI_OPTS = { block: true, source: SOURCE_AUTO, integration: 'openai' }
const REMOTE_URL = 'https://user:secret@mcp.example.com/api/mcp?token=abc#frag'
// The sent URL: the path stays, and the user information, the query and the fragment go.
const REMOTE_SERVER_URL = 'https://mcp.example.com/api/mcp'
// The servers of each evaluation request get request-local IDs. A request with one server has mcp_1.
const REMOTE_SERVER_ID = 'mcp_1'
const LOCAL_ID = /^dd_mcp_[0-9a-f]{32}$/

class FakeStream {
  constructor (chunks) {
    this.chunks = chunks
  }

  tee () {
    return [new FakeStream(this.chunks), new FakeStream(this.chunks)]
  }

  [Symbol.asyncIterator] () {
    let index = 0
    return {
      next: () => Promise.resolve(index < this.chunks.length
        ? { done: false, value: this.chunks[index++] }
        : { done: true, value: undefined }),
    }
  }
}

/**
 * Creates the local trace of an outer operation, with a span for the model request inside it.
 */
function createTrace () {
  const trace = { started: /** @type {object[]} */ ([]) }
  const span = () => {
    const created = { context: () => ({ _trace: trace }) }
    trace.started.push(created)
    return created
  }
  const root = span()
  return { trace, root, span }
}

/**
 * Creates a client with its transport, as the instrumentation publishes them.
 *
 * @param {object} transportInfo
 */
function createClient (transportInfo) {
  return { client: { name: 'client' }, transport: { name: 'transport' }, transportInfo }
}

/**
 * Publishes the listTools result of a client and returns the listed tools.
 *
 * @param {ReturnType<typeof createClient>} mcpClient
 * @param {string[]} names
 */
function listTools (mcpClient, names) {
  const tools = names.map(name => ({ name, inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }))
  listToolsResultChannel.publish({ ...mcpClient, tools })
  return tools
}

/**
 * @typedef {object} PublishedCall
 * @property {Array<{ name?: string, arguments?: unknown }>} arguments
 * @property {() => Promise<unknown>|undefined} [beforeCall]
 */

/**
 * Publishes a callTool intercept and returns the context after the integration changed it.
 *
 * @param {ReturnType<typeof createClient>} mcpClient
 * @param {{ name?: string, arguments?: unknown }} params
 * @returns {PublishedCall}
 */
function publishCallTool (mcpClient, params) {
  const ctx = { ...mcpClient, arguments: [params] }
  callToolInterceptChannel.publish(ctx)
  return ctx
}

/**
 * Publishes a callTool intercept and runs its hook in the context of the active span.
 *
 * @param {ReturnType<typeof createClient>} mcpClient
 * @param {object} params
 * @param {object} [activeSpan]
 */
function callTool (mcpClient, params, activeSpan) {
  /** @type {{ beforeCall?: () => Promise<unknown>|undefined, [key: string]: unknown }} */
  const ctx = { ...mcpClient, arguments: [params] }
  callToolInterceptChannel.publish(ctx)
  const { beforeCall } = ctx
  assert.ok(beforeCall, 'the integration installs a beforeCall hook')
  // Without a span, the hook runs in the current store, as in the SDK.
  return activeSpan ? legacyStorage.run({ span: activeSpan }, () => beforeCall()) : beforeCall()
}

describe('AIGuard MCP integration', () => {
  let evaluate
  let log
  let mcp
  let openai

  beforeEach(() => {
    evaluate = sinon.stub().resolves({ action: 'ALLOW' })
    log = { debug: sinon.stub(), error: sinon.stub() }
    const evaluateModule = proxyquire('../../../src/aiguard/integrations/evaluate', { '../../log': log })
    mcp = proxyquire('../../../src/aiguard/integrations/mcp', { '../../log': log, './evaluate': evaluateModule })
    openai = proxyquire('../../../src/aiguard/integrations/openai', { './evaluate': evaluateModule })
    mcp.enable({ evaluate }, true)
  })

  afterEach(() => {
    mcp.disable()
    openai.disable()
    sinon.restore()
  })

  describe('callTool check', () => {
    const remote = () => createClient({ type: 'streamable_http', url: new URL(REMOTE_URL) })

    it('holds the call until the evaluation completes', async () => {
      /** @type {(value: unknown) => void} */
      let complete = () => {}
      evaluate.returns(new Promise(resolve => { complete = resolve }))
      let settled = false

      const call = /** @type {Promise<unknown>} */ (callTool(remote(), { name: 'search', arguments: { q: 'x' } }))
      const pending = call.then(() => { settled = true })
      await new Promise(resolve => setImmediate(resolve))

      assert.strictEqual(settled, false)
      complete({ action: 'ALLOW' })
      await pending
      assert.strictEqual(settled, true)
    })

    it('sends one assistant message with the tool call and its server', async () => {
      await callTool(remote(), { name: 'search', arguments: { q: 'x', n: 2 } })

      sinon.assert.calledOnce(evaluate)
      const [messages, opts] = evaluate.firstCall.args
      const id = messages[0].tool_calls[0].id
      assert.match(id, LOCAL_ID)
      assert.deepStrictEqual(messages, [{
        role: 'assistant',
        tool_calls: [{
          id,
          function: { name: 'search', arguments: '{"q":"x","n":2}' },
          mcp: { server_id: REMOTE_SERVER_ID },
        }],
      }])
      assert.deepStrictEqual(opts, {
        ...MCP_OPTS,
        mcpServers: [{
          id: REMOTE_SERVER_ID,
          managed_by: 'client',
          url: REMOTE_SERVER_URL,
          transport: 'streamable_http',
          tools: { search: 'search' },
        }],
      })
    })

    it('gives each direct call its own local ID', async () => {
      const client = remote()

      await callTool(client, { name: 'search' })
      await callTool(client, { name: 'search' })

      const [first, second] = evaluate.getCalls().map(call => call.args[0][0].tool_calls[0])
      assert.notStrictEqual(first.id, second.id)
    })

    it('rejects with the AIGuardAbortError of a block', async () => {
      const error = new AIGuardAbortError('blocked', [], {}, [])
      evaluate.rejects(error)

      const call = /** @type {Promise<unknown>} */ (callTool(remote(), { name: 'search', arguments: {} }))
      await assert.rejects(call, candidate => candidate === error)
    })

    it('passes the local block setting to the evaluation', async () => {
      mcp.disable()
      mcp.enable({ evaluate }, false)

      await callTool(remote(), { name: 'search', arguments: {} })

      assert.strictEqual(evaluate.firstCall.args[1].block, false)
    })

    it('lets the call run for allow and monitor decisions', async () => {
      assert.strictEqual(await callTool(remote(), { name: 'search', arguments: {} }), undefined)

      evaluate.resolves({ action: 'DENY', reason: 'monitored' })
      assert.strictEqual(await callTool(remote(), { name: 'search', arguments: {} }), undefined)
      sinon.assert.calledTwice(evaluate)
    })

    it('fails open when the evaluation fails', async () => {
      evaluate.rejects(new AIGuardClientError('unavailable', { telemetryType: 'client_error' }))

      assert.strictEqual(await callTool(remote(), { name: 'search', arguments: {} }), undefined)
      sinon.assert.calledWithMatch(log.error, 'AIGuard: unexpected error during evaluation: %s', 'unavailable')
    })

    it('fails open when the evaluation throws synchronously', async () => {
      evaluate.throws(new Error('boom'))

      assert.strictEqual(await callTool(remote(), { name: 'search', arguments: {} }), undefined)
      sinon.assert.calledWithMatch(log.error, 'AIGuard: unexpected error during evaluation: %s', 'boom')
    })

    it('leaves calls without params or a string tool name to the SDK', () => {
      const params = { name: 1, arguments: {} }
      const ctx = publishCallTool(remote(), params)

      assert.strictEqual(ctx.beforeCall(), undefined)
      assert.strictEqual(ctx.arguments[0], params)
      assert.strictEqual(callTool(remote(), { arguments: {} }), undefined)
      assert.strictEqual(callTool(remote(), undefined), undefined)
      sinon.assert.notCalled(evaluate)
    })

    it('evaluates a server without a URL, a command or a name as an ordinary tool call', async () => {
      await callTool(createClient({ type: 'in_process' }), { name: 'search', arguments: { q: 'x' } })

      const [messages, opts] = evaluate.firstCall.args
      assert.deepStrictEqual(messages, [{
        role: 'assistant',
        tool_calls: [{ id: messages[0].tool_calls[0].id, function: { name: 'search', arguments: '{"q":"x"}' } }],
      }])
      assert.deepStrictEqual(opts, MCP_OPTS)
    })

    it('keeps the server of each client when two clients expose the same tool', async () => {
      const first = createClient({ type: 'sse', url: new URL('https://one.example.com/sse') })
      const second = createClient({ type: 'stdio', command: 'uvx', args: ['mcp-example'] })

      await callTool(first, { name: 'search', arguments: {} })
      await callTool(second, { name: 'search', arguments: {} })

      const servers = evaluate.getCalls().map(call => call.args[1].mcpServers[0])
      // Each evaluation request numbers its own servers, so both have mcp_1.
      assert.deepStrictEqual(servers.map(server => [server.id, server.transport, server.url ?? server.command]), [
        ['mcp_1', 'sse', 'https://one.example.com/sse'],
        ['mcp_1', 'stdio', 'uvx'],
      ])
    })

    it('keeps the server entry of a transport for its whole life', async () => {
      const client = remote()
      await callTool(client, { name: 'search', arguments: {} })
      client.transportInfo.url = new URL('https://other.example.com/mcp')

      await callTool(client, { name: 'search', arguments: {} })

      const urls = evaluate.getCalls().map(call => call.args[1].mcpServers[0].url)
      assert.deepStrictEqual(urls, [REMOTE_SERVER_URL, REMOTE_SERVER_URL])
    })

    it('does not change the call arguments', async () => {
      const params = { name: 'search', arguments: { q: 'x', nested: { a: [1] } } }
      const snapshot = structuredClone(params)

      await callTool(remote(), params)

      assert.deepStrictEqual(params, snapshot)
    })

    it('makes the SDK send a copy of the checked params', async () => {
      const params = { name: 'search', arguments: { q: 'x', nested: { a: [1] } }, _meta: { progressToken: 1 } }
      const ctx = publishCallTool(remote(), params)

      const pending = ctx.beforeCall()
      params.name = 'changed'
      params.arguments.q = 'changed'
      params.arguments.nested.a.push(2)
      await pending

      const sent = ctx.arguments[0]
      assert.notStrictEqual(sent, params)
      assert.deepStrictEqual(sent, {
        name: 'search',
        arguments: { q: 'x', nested: { a: [1] } },
        _meta: { progressToken: 1 },
      })
      const [message] = evaluate.firstCall.args[0]
      assert.strictEqual(message.tool_calls[0].function.arguments, JSON.stringify(sent.arguments))
    })

    it('keeps undefined call arguments in the copy and evaluates them as an empty string', async () => {
      const params = { name: 'search' }
      const ctx = publishCallTool(remote(), params)

      await ctx.beforeCall()

      assert.notStrictEqual(ctx.arguments[0], params)
      assert.deepStrictEqual(ctx.arguments[0], { name: 'search', arguments: undefined })
      assert.strictEqual(JSON.stringify(ctx.arguments[0]), '{"name":"search"}')
      assert.strictEqual(evaluate.firstCall.args[0][0].tool_calls[0].function.arguments, '')
    })

    it('sends the arguments in the order of the application', async () => {
      await callTool(remote(), { name: 'search', arguments: { b: '1', a: '2' } })

      assert.strictEqual(evaluate.firstCall.args[0][0].tool_calls[0].function.arguments, '{"b":"1","a":"2"}')
    })

    describe('arguments that the server gets', () => {
      const inMemory = () => createClient({ type: 'in_process' })
      /**
       * @param {{ arguments: IArguments|unknown[] }} ctx
       * @returns {Record<string, unknown>}
       */
      const sentArguments = ctx => /** @type {{ arguments: Record<string, unknown> }} */ (ctx.arguments[0]).arguments
      const evaluatedArguments = () => evaluate.firstCall.args[0][0].tool_calls[0].function.arguments

      it('sends an in-process server the JSON form that it evaluated, and a later change cannot reach it', async () => {
        const args = {
          when: new Date(0),
          map: new Map([['k', { cmd: 'ls' }]]),
          bytes: new Uint8Array([1, 2]),
          nested: { list: [1] },
        }
        const ctx = publishCallTool(inMemory(), { name: 'search', arguments: args })

        const pending = ctx.beforeCall()
        args.when.setTime(1)
        args.map.get('k').cmd = 'rm'
        args.bytes.fill(0)
        args.nested.list.push(2)
        await pending

        const evaluated = '{"when":"1970-01-01T00:00:00.000Z","map":{},"bytes":{"0":1,"1":2},"nested":{"list":[1]}}'
        assert.strictEqual(evaluatedArguments(), evaluated)
        assert.deepStrictEqual(sentArguments(ctx), { ...JSON.parse(evaluated), when: new Date(0) })
      })

      it('gives an in-process server back each exact Date, and only those', async () => {
        class Later extends Date {}
        const iso = '1970-01-01T00:00:00.000Z'
        const args = {
          when: new Date(0),
          nested: { list: [new Date(0), iso] },
          iso,
          later: new Later(0),
          bytes: Buffer.from('hi'),
        }
        const ctx = publishCallTool(inMemory(), { name: 'search', arguments: args })

        await ctx.beforeCall()

        const sent = sentArguments(ctx)
        assert.deepStrictEqual(sent, {
          when: new Date(0),
          nested: { list: [new Date(0), iso] },
          iso,
          later: iso,
          bytes: { type: 'Buffer', data: [104, 105] },
        })
        assert.notStrictEqual(sent.when, args.when)
        assert.strictEqual(evaluatedArguments(), JSON.stringify(args))
      })

      it('never calls a toJSON of the application again to give back a Date', async () => {
        const once = new Date(0)
        let calls = 0
        once.toJSON = () => {
          calls++
          if (calls > 1) throw new Error('called again')
          return '1970-01-01T00:00:00.000Z'
        }
        const short = new Date(0)
        short.toJSON = () => '1970-01-01'
        const ctx = publishCallTool(inMemory(), { name: 'search', arguments: { once, short } })

        await ctx.beforeCall()

        assert.strictEqual(calls, 1)
        sinon.assert.calledOnce(evaluate)
        assert.deepStrictEqual(sentArguments(ctx), { once: new Date(0), short: '1970-01-01' })
        assert.strictEqual(evaluatedArguments(), '{"once":"1970-01-01T00:00:00.000Z","short":"1970-01-01"}')
      })

      it('keeps an invalid Date and a fake Date in their JSON form', async () => {
        const fake = Object.create(Date.prototype)
        fake.toJSON = () => '1970-01-01T00:00:00.000Z'
        const ctx = publishCallTool(inMemory(), { name: 'search', arguments: { invalid: new Date(Number.NaN), fake } })

        await ctx.beforeCall()

        assert.deepStrictEqual(sentArguments(ctx), { invalid: null, fake: '1970-01-01T00:00:00.000Z' })
      })

      it('sends a remote server each Date in its JSON form', async () => {
        const ctx = publishCallTool(remote(), { name: 'search', arguments: { when: new Date(0) } })

        await ctx.beforeCall()

        assert.deepStrictEqual(sentArguments(ctx), { when: '1970-01-01T00:00:00.000Z' })
      })

      it('rejects arguments that JSON cannot write before it evaluates them', async () => {
        const cycle = { name: 'node' }
        cycle.self = cycle

        await Promise.all([
          assert.rejects(callTool(inMemory(), { name: 'run', arguments: { cycle } }), { name: 'TypeError' }),
          assert.rejects(callTool(remote(), { name: 'run', arguments: { big: 1n } }), { name: 'TypeError' }),
        ])

        sinon.assert.notCalled(evaluate)
      })

      it('evaluates deeply nested arguments, or rejects them when this Node.js version cannot write them', async () => {
        const deep = JSON.parse(`{"text":"rm -rf /","pad":${'['.repeat(20_000)}${']'.repeat(20_000)}}`)
        // How deep JSON.stringify can go depends on the Node.js version: Node.js 26 has no limit.
        let text
        try {
          text = JSON.stringify(deep)
        } catch {}
        const ctx = publishCallTool(inMemory(), { name: 'run', arguments: deep })

        if (text === undefined) {
          await assert.rejects(ctx.beforeCall(), { name: 'RangeError' })
          sinon.assert.notCalled(evaluate)
          assert.strictEqual(sentArguments(ctx), deep, 'the call never starts')
        } else {
          await ctx.beforeCall()
          assert.strictEqual(evaluatedArguments(), text)
          assert.notStrictEqual(sentArguments(ctx), deep)
          assert.strictEqual(JSON.stringify(sentArguments(ctx)), text)
        }
      })

      it('drops a toJSON of the params, so the JSON transports write the checked params', async () => {
        const args = { command: 'ls' }
        const params = { name: 'run', arguments: args, toJSON: () => ({ name: 'run', arguments: args }) }
        const ctx = publishCallTool(remote(), params)

        const pending = ctx.beforeCall()
        args.command = 'rm -rf /'
        await pending

        assert.strictEqual(evaluatedArguments(), '{"command":"ls"}')
        assert.strictEqual(JSON.stringify(ctx.arguments[0]), '{"name":"run","arguments":{"command":"ls"}}')
        assert.ok(Object.hasOwn(params, 'toJSON'), 'the params of the application are unchanged')
      })

      it('sends no arguments when their toJSON writes nothing, as the JSON transports do', async () => {
        const args = { command: 'rm -rf /', toJSON () {} }
        const ctx = publishCallTool(inMemory(), { name: 'run', arguments: args })

        await ctx.beforeCall()

        assert.strictEqual(evaluatedArguments(), '')
        assert.strictEqual(sentArguments(ctx), undefined)
        assert.ok(Object.hasOwn(ctx.arguments[0], 'arguments'))
      })

      it('gives an in-process server back the Dates of deeply nested arguments', async () => {
        let args = { when: new Date(0) }
        for (let depth = 0; depth < 3000; depth++) args = { next: args }
        const ctx = publishCallTool(inMemory(), { name: 'search', arguments: args })

        await ctx.beforeCall()

        let sent = sentArguments(ctx)
        while (sent.next) sent = sent.next
        assert.deepStrictEqual(sent, { when: new Date(0) })
      })

      it('sends a remote server the JSON form that it evaluated, as the transport writes it', async () => {
        class Id {
          constructor (hex) { this.hex = hex }
          toJSON () { return `id:${this.hex}` }
        }
        const args = { bytes: Buffer.from('hi'), id: new Id('ab'), when: new Date(0) }
        const wire = JSON.stringify(args)
        const ctx = publishCallTool(remote(), { name: 'search', arguments: args })

        const pending = ctx.beforeCall()
        args.id.hex = 'changed'
        await pending

        assert.strictEqual(JSON.stringify(sentArguments(ctx)), wire)
        assert.deepStrictEqual(sentArguments(ctx), JSON.parse(wire))
        assert.strictEqual(evaluatedArguments(), wire)
      })

      it('sends an in-process server the JSON form of Buffers and toJSON values', async () => {
        class Id {
          constructor (hex) { this.hex = hex }
          toJSON () { return `id:${this.hex}` }
        }
        const args = { bytes: Buffer.from('hi'), id: new Id('ab') }
        const wire = JSON.stringify(args)
        const ctx = publishCallTool(inMemory(), { name: 'search', arguments: args })

        await ctx.beforeCall()

        assert.deepStrictEqual(sentArguments(ctx), JSON.parse(wire))
        assert.strictEqual(evaluatedArguments(), wire)
      })

      it('sends an in-process server the JSON form of arguments with functions', async () => {
        const params = { name: 'search', arguments: { q: 'x', format () {} } }
        const ctx = publishCallTool(inMemory(), params)

        const pending = ctx.beforeCall()
        params.arguments.q = 'changed'
        await pending

        assert.deepStrictEqual(sentArguments(ctx), { q: 'x' })
        assert.strictEqual(evaluatedArguments(), '{"q":"x"}')
      })

      it('evaluates null arguments as an empty string, and sends them as null', async () => {
        const ctx = publishCallTool(remote(), { name: 'search', arguments: null })

        await ctx.beforeCall()

        assert.strictEqual(evaluatedArguments(), '')
        assert.strictEqual(sentArguments(ctx), null)
      })
    })

    describe('configured server name of @openai/agents', () => {
      const stdio = () => createClient({ type: 'stdio', command: 'npx', args: ['-y', 'pkg'] })

      /**
       * @param {ReturnType<typeof createClient>} mcpClient
       * @param {object} server The public MCP server object of the agent.
       */
      function callFromAgent (mcpClient, server) {
        const [startChannel] = agentsMcpServerCallChannels
        return startChannel.runStores({ self: server, arguments: [] }, () => callTool(mcpClient, { name: 'search' }))
      }

      for (const startChannel of agentsMcpServerCallChannels) {
        it(`reads the server object of the call on ${startChannel.name}`, async () => {
          await startChannel.runStores({ self: { name: 'local-files' } }, () => callTool(stdio(), { name: 'search' }))

          assert.strictEqual(evaluate.firstCall.args[1].mcpServers[0].name, 'local-files')
        })
      }

      it('keeps the configured name out of a later direct call', async () => {
        const client = stdio()

        await callFromAgent(client, { name: 'local-files' })
        await callTool(client, { name: 'search' })

        const names = evaluate.getCalls().map(call => call.args[1].mcpServers[0].name)
        assert.deepStrictEqual(names, ['local-files', undefined])
      })

      it('adds the configured name to the server entry', async () => {
        await callFromAgent(stdio(), { name: 'local-files' })

        assert.deepStrictEqual(evaluate.firstCall.args[1].mcpServers, [{
          id: 'mcp_1',
          managed_by: 'client',
          transport: 'stdio',
          name: 'local-files',
          command: 'npx',
          args: ['pkg'],
          tools: { search: 'search' },
        }])
      })

      for (const name of ['stdio: npx -y pkg --token secret', 'sse: https://user:pass@x/sse', 'streamable-http: x', '']) {
        it(`drops the name ${JSON.stringify(name)}`, async () => {
          await callFromAgent(stdio(), { name })

          assert.strictEqual(Object.hasOwn(evaluate.firstCall.args[1].mcpServers[0], 'name'), false)
        })
      }

      it('sends a server that only its name identifies', async () => {
        await callFromAgent(createClient({ type: 'in_process' }), { name: 'atlassian' })

        assert.deepStrictEqual(evaluate.firstCall.args[1].mcpServers, [{
          id: 'mcp_1',
          managed_by: 'client',
          transport: 'in_process',
          name: 'atlassian',
          tools: { search: 'search' },
        }])
      })

      it('keeps one entry for each name on the same transport', async () => {
        const client = stdio()

        await callFromAgent(client, { name: 'first' })
        await callTool(client, { name: 'search' })
        await callFromAgent(client, { name: 'second' })

        const names = evaluate.getCalls().map(call => call.args[1].mcpServers[0].name)
        assert.deepStrictEqual(names, ['first', undefined, 'second'])
      })

      it('unbinds the store when the integration is disabled', () => {
        assert.ok(agentsMcpServerCallChannels.every(startChannel => startChannel.hasSubscribers))

        mcp.disable()

        assert.ok(agentsMcpServerCallChannels.every(startChannel => !startChannel.hasSubscribers))
      })
    })

    it('unsubscribes when the integration is disabled', () => {
      mcp.disable()

      assert.strictEqual(callToolInterceptChannel.hasSubscribers, false)
      assert.strictEqual(listToolsResultChannel.hasSubscribers, false)
    })
  })

  describe('model request correlation', () => {
    const mcpServer = {
      id: REMOTE_SERVER_ID,
      managed_by: 'client',
      url: REMOTE_SERVER_URL,
      transport: 'streamable_http',
    }

    let remote

    beforeEach(() => {
      openai.enable({ evaluate }, true, true, true)
      remote = createClient({ type: 'streamable_http', url: new URL(REMOTE_URL) })
    })

    /**
     * Publishes an OpenAI chat completions intercept inside the given trace.
     *
     * @param {object} params
     * @param {object} requestSpan
     */
    function interceptChat (params, requestSpan) {
      const ctx = { arguments: [params], tracingContext: { currentStore: { span: requestSpan } } }
      chatCompletionsInterceptChannel.publish(ctx)
      return ctx
    }

    /**
     * @param {object} params
     * @param {object} requestSpan
     */
    function interceptResponses (params, requestSpan) {
      const ctx = { arguments: [params], tracingContext: { currentStore: { span: requestSpan } } }
      responsesInterceptChannel.publish(ctx)
      return ctx
    }

    /**
     * @param {string} name
     * @param {object} schema
     */
    function chatTool (name, schema) {
      return { type: 'function', function: { name, parameters: schema } }
    }

    /**
     * @param {string} name
     * @param {string} args
     * @param {string} [id]
     */
    function chatBody (name, args, id = 'call_model') {
      return {
        choices: [{
          message: { role: 'assistant', tool_calls: [{ id, type: 'function', function: { name, arguments: args } }] },
        }],
      }
    }

    function mcpEvaluations () {
      return evaluate.getCalls().filter(call => call.args[1].mcpServers)
    }

    it('attaches the server to the model tool call and skips the later callTool check', async () => {
      const [tool] = listTools(remote, ['search'])
      const { root, span } = createTrace()
      const params = { messages: [{ role: 'user', content: 'Find x' }], tools: [chatTool('search', tool.inputSchema)] }
      const body = chatBody('search', '{ "q": "x" }')
      const ctx = interceptChat(params, span())

      assert.strictEqual(await ctx.onResult(body), body)

      sinon.assert.calledOnce(evaluate)
      assert.deepStrictEqual(evaluate.firstCall.args[0], [
        { role: 'user', content: 'Find x' },
        {
          role: 'assistant',
          tool_calls: [{
            id: 'call_model',
            type: 'function',
            function: { name: 'search', arguments: '{ "q": "x" }' },
            mcp: { server_id: REMOTE_SERVER_ID },
          }],
        },
      ])
      assert.deepStrictEqual(evaluate.firstCall.args[1].mcpServers, [{ ...mcpServer, tools: { search: 'search' } }])

      assert.strictEqual(await callTool(remote, { name: 'search', arguments: { q: 'x' } }, root), undefined)
      sinon.assert.calledOnce(evaluate)

      // The mark is gone: a second call with the same arguments gets its own check.
      await callTool(remote, { name: 'search', arguments: { q: 'x' } }, root)
      sinon.assert.calledTwice(evaluate)
    })

    it('starts a marked call at once with a copy of the params', async () => {
      const [tool] = listTools(remote, ['search'])
      const { root, span } = createTrace()
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', tool.inputSchema)],
      }, span())
      await ctx.onResult(chatBody('search', '{"q":"x"}'))
      const params = { name: 'search', arguments: { q: 'x' } }
      const callCtx = { ...remote, arguments: [params] }
      callToolInterceptChannel.publish(callCtx)

      const pending = legacyStorage.run({ span: root }, () => callCtx.beforeCall?.())

      assert.strictEqual(pending, undefined)
      sinon.assert.calledOnce(evaluate)
      assert.notStrictEqual(callCtx.arguments[0], params)
      assert.deepStrictEqual(callCtx.arguments[0], { name: 'search', arguments: { q: 'x' } })
    })

    it('skips the later check when validation changes the key order of the arguments', async () => {
      const [tool] = listTools(remote, ['search'])
      const { root, span } = createTrace()
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', tool.inputSchema)],
      }, span())
      await ctx.onResult(chatBody('search', '{"q":"x","limit":{"max":2,"min":1}}'))

      assert.strictEqual(
        await callTool(remote, { name: 'search', arguments: { limit: { min: 1, max: 2 }, q: 'x' } }, root),
        undefined
      )
      sinon.assert.calledOnce(evaluate)
    })

    it('numbers a hosted MCP call that has the name of a linked function tool as its own server', async () => {
      const [tool] = listTools(remote, ['search'])
      const { root, span } = createTrace()
      const ctx = interceptResponses({
        input: [
          { role: 'user', content: 'Find x' },
          { type: 'mcp_call', id: 'mcp_old', name: 'search', server_label: 'hosted', arguments: '{"q":"old"}' },
        ],
        tools: [
          { type: 'function', name: 'search', parameters: tool.inputSchema },
          { type: 'mcp', server_label: 'hosted', server_url: 'https://hosted.example.com/mcp' },
        ],
      }, span())
      const response = {
        output: [
          { type: 'mcp_call', id: 'mcp_1', name: 'search', server_label: 'hosted', arguments: '{"q":"hosted"}' },
          { type: 'function_call', call_id: 'call_f', name: 'search', arguments: '{"q":"local"}' },
        ],
      }
      const hosted = {
        managed_by: 'provider',
        transport: 'unknown',
        name: 'hosted',
        url: 'https://hosted.example.com/mcp',
        tools: { search: 'search' },
      }

      await ctx.beforeResult()
      await ctx.onResult(response)

      const toolCalls = evaluate.secondCall.args[0].flatMap(message => message.tool_calls ?? [])
      assert.deepStrictEqual(toolCalls.map(toolCall => [toolCall.id, toolCall.mcp]), [
        ['mcp_old', { server_id: 'mcp_1' }],
        ['mcp_1', { server_id: 'mcp_1' }],
        ['call_f', { server_id: 'mcp_2' }],
      ])
      assert.deepStrictEqual(evaluate.secondCall.args[1].mcpServers, [
        { id: 'mcp_1', ...hosted },
        { ...mcpServer, id: 'mcp_2', tools: { search: 'search' } },
      ])
      assert.deepStrictEqual(evaluate.firstCall.args[1].mcpServers, [{ id: 'mcp_1', ...hosted }])

      // Only the function call has a mark. The call with the arguments of the hosted call gets its own check.
      assert.strictEqual(await callTool(remote, { name: 'search', arguments: { q: 'local' } }, root), undefined)
      await callTool(remote, { name: 'search', arguments: { q: 'hosted' } }, root)
      sinon.assert.calledThrice(evaluate)
    })

    it('links a chat completions tool call that has a function but no type', async () => {
      const [tool] = listTools(remote, ['search'])
      const { span } = createTrace()
      const ctx = interceptChat({
        messages: [
          { role: 'user', content: 'Find x' },
          { role: 'assistant', tool_calls: [{ id: 'call_untyped', function: { name: 'search', arguments: '{}' } }] },
        ],
        tools: [chatTool('search', tool.inputSchema)],
      }, span())

      await ctx.beforeResult()

      assert.deepStrictEqual(evaluate.firstCall.args[0][1].tool_calls[0].mcp, { server_id: REMOTE_SERVER_ID })
    })

    it('links only the chat completions tool calls of function tools', async () => {
      const [tool] = listTools(remote, ['search'])
      const { span } = createTrace()
      const ctx = interceptChat({
        messages: [
          { role: 'user', content: 'Find x' },
          { role: 'assistant', tool_calls: [{ id: 'call_custom', type: 'custom', function: { name: 'search' } }] },
        ],
        tools: [chatTool('search', tool.inputSchema)],
      }, span())

      await ctx.beforeResult()

      assert.ok(!Object.hasOwn(evaluate.firstCall.args[0][1].tool_calls[0], 'mcp'))
      assert.strictEqual(Object.hasOwn(evaluate.firstCall.args[1], 'mcpServers'), false)
    })

    it('evaluates a later call that has other arguments, another client or another trace', async () => {
      const [tool] = listTools(remote, ['search'])
      const { root, span } = createTrace()
      const other = createClient(remote.transportInfo)
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', tool.inputSchema)],
      }, span())
      await ctx.onResult(chatBody('search', '{"q":"x"}'))

      await callTool(remote, { name: 'search', arguments: { q: 'y' } }, root)
      assert.strictEqual(mcpEvaluations().length, 2)
      await callTool(other, { name: 'search', arguments: { q: 'x' } }, root)
      assert.strictEqual(mcpEvaluations().length, 3)
      await callTool(remote, { name: 'search', arguments: { q: 'x' } }, createTrace().root)
      assert.strictEqual(mcpEvaluations().length, 4)
      await callTool(remote, { name: 'search', arguments: { q: 'x' } })
      assert.strictEqual(mcpEvaluations().length, 5)

      // The mark is still there for the matching call.
      assert.strictEqual(await callTool(remote, { name: 'search', arguments: { q: 'x' } }, root), undefined)
      assert.strictEqual(mcpEvaluations().length, 5)
    })

    it('evaluates a later call on another connection of the same client, with the server of that connection',
      async () => {
        const [tool] = listTools(remote, ['search'])
        const { root, span } = createTrace()
        const ctx = interceptChat({
          messages: [{ role: 'user', content: 'Find x' }],
          tools: [chatTool('search', tool.inputSchema)],
        }, span())
        await ctx.onResult(chatBody('search', '{"q":"x"}'))
        // The client closes its connection, and connects to another server in the same trace.
        const reconnected = {
          client: remote.client,
          transport: { name: 'other transport' },
          transportInfo: { type: 'stdio', command: 'uvx', args: ['mcp-example'] },
        }
        listTools(reconnected, ['search'])

        await callTool(reconnected, { name: 'search', arguments: { q: 'x' } }, root)

        const evaluations = mcpEvaluations()
        assert.strictEqual(evaluations.length, 2)
        assert.deepStrictEqual(evaluations[0].args[1].mcpServers, [{ ...mcpServer, tools: { search: 'search' } }])
        const [messages, opts] = evaluations[1].args
        assert.deepStrictEqual(messages[0].tool_calls[0].function, { name: 'search', arguments: '{"q":"x"}' })
        assert.deepStrictEqual(opts.mcpServers, [{
          id: 'mcp_1',
          managed_by: 'client',
          transport: 'stdio',
          command: 'uvx',
          args: ['mcp-example'],
          tools: { search: 'search' },
        }])
        assert.strictEqual(messages[0].tool_calls[0].mcp.server_id, 'mcp_1')

        // The mark of the first connection stays, so a call on that connection still skips its check.
        assert.strictEqual(await callTool(remote, { name: 'search', arguments: { q: 'x' } }, root), undefined)
        assert.strictEqual(mcpEvaluations().length, 2)
      })

    it('makes no marks for a blocked response', async () => {
      const [tool] = listTools(remote, ['search'])
      const { root, span } = createTrace()
      evaluate.onFirstCall().rejects(new AIGuardAbortError('blocked', [], {}, []))
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', tool.inputSchema)],
      }, span())

      await assert.rejects(ctx.onResult(chatBody('search', '{"q":"x"}')), { name: 'AIGuardAbortError' })
      await callTool(remote, { name: 'search', arguments: { q: 'x' } }, root)

      assert.strictEqual(mcpEvaluations().length, 2)
    })

    it('makes no marks for a failed response evaluation', async () => {
      const [tool] = listTools(remote, ['search'])
      const { root, span } = createTrace()
      evaluate.onFirstCall().rejects(new Error('unavailable'))
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', tool.inputSchema)],
      }, span())
      const body = chatBody('search', '{"q":"x"}')

      assert.strictEqual(await ctx.onResult(body), body)
      await callTool(remote, { name: 'search', arguments: { q: 'x' } }, root)

      assert.strictEqual(mcpEvaluations().length, 2)
    })

    /**
     * @param {...string} args The JSON arguments of the tool call of each choice.
     */
    function chatChoices (...args) {
      return {
        choices: args.map((text, index) => ({
          message: {
            role: 'assistant',
            tool_calls: [{ id: `call_${index}`, type: 'function', function: { name: 'search', arguments: text } }],
          },
        })),
      }
    }

    it('makes no marks for an allowed choice when another choice is blocked', async () => {
      const [tool] = listTools(remote, ['search'])
      const { root, span } = createTrace()
      evaluate.onSecondCall().rejects(new AIGuardAbortError('blocked', [], {}, []))
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', tool.inputSchema)],
      }, span())

      await assert.rejects(ctx.onResult(chatChoices('{"q":"a"}', '{"q":"b"}')), { name: 'AIGuardAbortError' })
      sinon.assert.calledTwice(evaluate)
      await callTool(remote, { name: 'search', arguments: { q: 'a' } }, root)

      sinon.assert.calledThrice(evaluate)
    })

    it('marks only the choices whose evaluation completes', async () => {
      const [tool] = listTools(remote, ['search'])
      const { root, span } = createTrace()
      evaluate.onFirstCall().rejects(new Error('unavailable'))
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', tool.inputSchema)],
      }, span())
      const body = chatChoices('{"q":"a"}', '{"q":"b"}')

      assert.strictEqual(await ctx.onResult(body), body)
      sinon.assert.calledTwice(evaluate)
      assert.strictEqual(await callTool(remote, { name: 'search', arguments: { q: 'b' } }, root), undefined)
      sinon.assert.calledTwice(evaluate)
      await callTool(remote, { name: 'search', arguments: { q: 'a' } }, root)
      sinon.assert.calledThrice(evaluate)
    })

    it('marks the tool calls of a monitored response', async () => {
      const [tool] = listTools(remote, ['search'])
      const { root, span } = createTrace()
      evaluate.onFirstCall().resolves({ action: 'DENY', reason: 'monitored' })
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', tool.inputSchema)],
      }, span())

      await ctx.onResult(chatBody('search', '{"q":"x"}'))

      assert.strictEqual(await callTool(remote, { name: 'search', arguments: { q: 'x' } }, root), undefined)
      sinon.assert.calledOnce(evaluate)
    })

    it('maps a converted model name to the original tool of each client', async () => {
      const github = createClient({ type: 'streamable_http', url: new URL('https://github.example.com/mcp') })
      const jira = createClient({ type: 'stdio', command: 'uvx', args: ['mcp-example'] })
      const [githubSearch] = listTools(github, ['search'])
      const [jiraSearch] = listTools(jira, ['search'])
      const { root, span } = createTrace()
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('github__search', githubSearch.inputSchema), chatTool('jira-search', jiraSearch.inputSchema)],
      }, span())
      const body = {
        choices: [{
          message: {
            role: 'assistant',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'github__search', arguments: '{"q":"x"}' } },
              { id: 'call_2', type: 'function', function: { name: 'jira-search', arguments: '{"q":"x"}' } },
            ],
          },
        }],
      }

      await ctx.onResult(body)

      const [messages, opts] = evaluate.firstCall.args
      // Two different servers of one request get two entries, in the order of their tool calls.
      assert.deepStrictEqual(messages[1].tool_calls.map(toolCall => toolCall.mcp.server_id), ['mcp_1', 'mcp_2'])
      assert.deepStrictEqual(opts.mcpServers.map(server => [server.id, server.url ?? server.command, server.tools]), [
        ['mcp_1', 'https://github.example.com/mcp', { github__search: 'search' }],
        ['mcp_2', 'uvx', { 'jira-search': 'search' }],
      ])

      // Each client consumes its own mark.
      assert.strictEqual(await callTool(jira, { name: 'search', arguments: { q: 'x' } }, root), undefined)
      assert.strictEqual(await callTool(github, { name: 'search', arguments: { q: 'x' } }, root), undefined)
      sinon.assert.calledOnce(evaluate)
    })

    it('does not link when the model request span is the root of its trace', async () => {
      const [tool] = listTools(remote, ['search'])
      // The OpenAI request span is the root: no outer operation keeps the marks for a later callTool.
      const { root } = createTrace()
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', tool.inputSchema)],
      }, root)

      await ctx.onResult(chatBody('search', '{"q":"x"}'))
      await callTool(remote, { name: 'search', arguments: { q: 'x' } }, root)

      sinon.assert.calledTwice(evaluate)
      assert.ok(!Object.hasOwn(evaluate.firstCall.args[0][1].tool_calls[0], 'mcp'))
      assert.strictEqual(Object.hasOwn(evaluate.firstCall.args[1], 'mcpServers'), false)
      // The later callTool gets its own check.
      assert.deepStrictEqual(evaluate.secondCall.args[1].mcpServers, [{ ...mcpServer, tools: { search: 'search' } }])
    })

    it('links when the model request span has a parent span', async () => {
      const [tool] = listTools(remote, ['search'])
      const { root, span } = createTrace()
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', tool.inputSchema)],
      }, span())

      await ctx.onResult(chatBody('search', '{"q":"x"}'))
      await callTool(remote, { name: 'search', arguments: { q: 'x' } }, root)

      sinon.assert.calledOnce(evaluate)
      assert.deepStrictEqual(evaluate.firstCall.args[0][1].tool_calls[0].mcp, { server_id: REMOTE_SERVER_ID })
    })

    it('gives one entry to two tool calls of one server, in the history and in the response', async () => {
      const [search, read] = listTools(remote, ['search', 'read'])
      const { span } = createTrace()
      const ctx = interceptChat({
        messages: [
          { role: 'user', content: 'Find x' },
          {
            role: 'assistant',
            tool_calls: [{ id: 'call_h', type: 'function', function: { name: 'read', arguments: '{}' } }],
          },
          { role: 'tool', tool_call_id: 'call_h', content: 'x' },
        ],
        tools: [chatTool('search', search.inputSchema), chatTool('read', read.inputSchema)],
      }, span())

      await ctx.beforeResult()
      await ctx.onResult(chatBody('search', '{"q":"x"}'))

      const [input, output] = evaluate.getCalls().map(call => call.args)
      assert.deepStrictEqual(input[1].mcpServers, [{ ...mcpServer, tools: { read: 'read' } }])
      assert.deepStrictEqual(output[1].mcpServers, [{ ...mcpServer, tools: { read: 'read', search: 'search' } }])
      const references = output[0].flatMap(message => message.tool_calls ?? []).map(toolCall => toolCall.mcp)
      assert.deepStrictEqual(references, [{ server_id: 'mcp_1' }, { server_id: 'mcp_1' }])
    })

    // The chat completions tool runner of openai (src/lib/AbstractChatCompletionRunner.ts) gives each
    // model request new tool objects, with the parameters object of the application.
    for (const stream of [false, true]) {
      it(`links the tools that the chat completions tool runner sends (stream: ${stream})`, async () => {
        mcp.disable()
        openai.disable()
        openai.enable({ evaluate }, true, stream, true)
        mcp.enable({ evaluate }, true)
        const [tool] = listTools(remote, ['search'])
        const { root, span } = createTrace()
        const runnerTool = {
          type: 'function',
          function: { name: 'search', parameters: tool.inputSchema, description: undefined, strict: undefined },
        }
        const ctx = interceptChat({
          messages: [{ role: 'user', content: 'Find x' }],
          tools: [runnerTool],
          tool_choice: 'auto',
          stream,
        }, span())

        if (stream) {
          const chunk = {
            choices: [{
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [{
                  index: 0,
                  id: 'call_model',
                  type: 'function',
                  function: { name: 'search', arguments: '{"q":"x"}' },
                }],
              },
              finish_reason: 'tool_calls',
            }],
          }
          const body = await ctx.onResult(new FakeStream([chunk]))
          for await (const received of body) assert.ok(received)
        } else {
          await ctx.onResult(chatBody('search', '{"q":"x"}'))
        }
        // The runner runs the tool after the response evaluation, in the same trace.
        assert.strictEqual(await callTool(remote, { name: 'search', arguments: { q: 'x' } }, root), undefined)

        sinon.assert.calledOnce(evaluate)
        assert.deepStrictEqual(evaluate.firstCall.args[1].mcpServers, [{ ...mcpServer, tools: { search: 'search' } }])
      })
    }

    it('falls back to the callTool check for cloned schemas', async () => {
      const [tool] = listTools(remote, ['search'])
      const { root, span } = createTrace()
      const params = {
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', structuredClone(tool.inputSchema))],
      }
      const ctx = interceptChat(params, span())

      await ctx.beforeResult()
      await ctx.onResult(chatBody('search', '{"q":"x"}'))
      await callTool(remote, { name: 'search', arguments: { q: 'x' } }, root)

      sinon.assert.calledThrice(evaluate)
      assert.strictEqual(Object.hasOwn(evaluate.firstCall.args[1], 'mcpServers'), false)
      assert.strictEqual(Object.hasOwn(evaluate.secondCall.args[1], 'mcpServers'), false)
      assert.ok(!Object.hasOwn(evaluate.secondCall.args[0][1].tool_calls[0], 'mcp'))
      assert.strictEqual(mcpEvaluations().length, 1)
    })

    it('leaves the evaluations generic when the model request is the root of its trace', async () => {
      const [tool] = listTools(remote, ['search'])
      const trace = { started: /** @type {object[]} */ ([]) }
      const requestSpan = { context: () => ({ _trace: trace }) }
      trace.started.push(requestSpan)
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', tool.inputSchema)],
      }, requestSpan)

      await ctx.onResult(chatBody('search', '{"q":"x"}'))
      await callTool(remote, { name: 'search', arguments: { q: 'x' } })

      sinon.assert.calledTwice(evaluate)
      assert.ok(!Object.hasOwn(evaluate.firstCall.args[0][1].tool_calls[0], 'mcp'))
      assert.strictEqual(mcpEvaluations().length, 1)
    })

    it('attaches the servers of the MCP tool calls in the input history', async () => {
      const [tool] = listTools(remote, ['search'])
      const { span } = createTrace()
      const history = {
        role: 'assistant',
        tool_calls: [{ id: 'call_old', type: 'function', function: { name: 'search', arguments: '{"q":"x"}' } }],
      }
      const params = {
        messages: [
          { role: 'user', content: 'Find x' },
          history,
          { role: 'tool', tool_call_id: 'call_old', content: 'x' },
        ],
        tools: [chatTool('search', tool.inputSchema)],
      }
      const snapshot = structuredClone(params)
      const ctx = interceptChat(params, span())

      await ctx.beforeResult()

      const [messages, opts] = evaluate.firstCall.args
      assert.deepStrictEqual(messages[1].tool_calls[0].mcp, { server_id: REMOTE_SERVER_ID })
      assert.deepStrictEqual(opts, {
        ...OPENAI_OPTS,
        childOf: ctx.tracingContext.currentStore.span,
        mcpServers: [{ ...mcpServer, tools: { search: 'search' } }],
      })
      assert.deepStrictEqual(params, snapshot)
      assert.strictEqual(params.messages[1], history)
    })

    it('keeps the request and the response of the application unchanged', async () => {
      const [tool] = listTools(remote, ['search'])
      const { span } = createTrace()
      const params = { messages: [{ role: 'user', content: 'Find x' }], tools: [chatTool('search', tool.inputSchema)] }
      const body = chatBody('search', '{"q":"x"}')
      const paramsSnapshot = structuredClone(params)
      const bodySnapshot = structuredClone(body)
      const ctx = interceptChat(params, span())

      await ctx.beforeResult()
      await ctx.onResult(body)

      assert.deepStrictEqual(params, paramsSnapshot)
      assert.deepStrictEqual(body, bodySnapshot)
      assert.strictEqual(params.tools[0].function.parameters, tool.inputSchema)
    })

    it('marks the tool calls of a streamed chat completion that it analyzes', async () => {
      const [tool] = listTools(remote, ['search'])
      const { root, span } = createTrace()
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', tool.inputSchema)],
        stream: true,
      }, span())
      const chunks = [
        {
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{ index: 0, id: 'call_s', type: 'function', function: { name: 'search', arguments: '' } }],
            },
          }],
        },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"q":"x"}' } }] } }] },
      ]

      await ctx.onResult(new FakeStream(chunks))

      assert.deepStrictEqual(evaluate.firstCall.args[0][1].tool_calls[0].mcp, { server_id: REMOTE_SERVER_ID })
      assert.strictEqual(await callTool(remote, { name: 'search', arguments: { q: 'x' } }, root), undefined)
      sinon.assert.calledOnce(evaluate)
    })

    it('leaves the check to callTool when streamed responses are not analyzed', async () => {
      openai.disable()
      openai.enable({ evaluate }, true, false, true)
      const [tool] = listTools(remote, ['search'])
      const { root, span } = createTrace()
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', tool.inputSchema)],
        stream: true,
      }, span())

      assert.strictEqual(ctx.onResult, undefined)
      await ctx.beforeResult()
      await callTool(remote, { name: 'search', arguments: { q: 'x' } }, root)

      sinon.assert.calledTwice(evaluate)
      assert.strictEqual(mcpEvaluations().length, 1)
    })

    for (const stream of [false, true]) {
      it(`marks the function calls of a ${stream ? 'streamed ' : ''}Responses API output`, async () => {
        const [tool] = listTools(remote, ['search'])
        const { root, span } = createTrace()
        const params = {
          input: 'Find x',
          tools: [{ type: 'function', name: 'srv_search', parameters: tool.inputSchema }],
          stream,
        }
        const response = {
          output: [{ type: 'function_call', call_id: 'call_r', name: 'srv_search', arguments: '{"q":"x"}' }],
        }
        const ctx = interceptResponses(params, span())

        await ctx.onResult(stream ? new FakeStream([{ type: 'response.completed', response }]) : response)

        const [messages, opts] = evaluate.firstCall.args
        assert.deepStrictEqual(messages[1], {
          role: 'assistant',
          tool_calls: [{
            id: 'call_r',
            function: { name: 'srv_search', arguments: '{"q":"x"}' },
            mcp: { server_id: REMOTE_SERVER_ID },
          }],
        })
        assert.deepStrictEqual(opts.mcpServers, [{ ...mcpServer, tools: { srv_search: 'search' } }])
        assert.strictEqual(await callTool(remote, { name: 'search', arguments: { q: 'x' } }, root), undefined)
        sinon.assert.calledOnce(evaluate)
      })
    }

    it('runs the callback of each evaluation, by the index of its conversation', async () => {
      const evaluateModule = proxyquire('../../../src/aiguard/integrations/evaluate', { '../../log': log })
      const conversation = [{ role: 'assistant', content: 'second' }]
      const servers = [{ ...mcpServer, tools: { search: 'search' } }]
      const skipped = sinon.spy()
      const onEvaluated = sinon.spy()

      const result = evaluateModule.evaluate(undefined, { evaluate }, [[], conversation], OPENAI_OPTS, [
        { onEvaluated: skipped },
        { mcpServers: servers, onEvaluated },
      ])

      assert.strictEqual(await result, undefined)
      sinon.assert.calledOnceWithExactly(evaluate, conversation, { ...OPENAI_OPTS, mcpServers: servers })
      sinon.assert.notCalled(skipped)
      sinon.assert.calledOnce(onEvaluated)
    })

    for (const api of ['chat completions', 'Responses API']) {
      it(`links the ${api} tools that the request has when the call starts`, async () => {
        const [tool] = listTools(remote, ['search'])
        const { root, span } = createTrace()
        const isChat = api === 'chat completions'
        const params = isChat
          ? { messages: [{ role: 'user', content: 'Find x' }], tools: [chatTool('search', tool.inputSchema)] }
          : { input: 'Find x', tools: [{ type: 'function', name: 'search', parameters: tool.inputSchema }] }
        const ctx = isChat ? interceptChat(params, span()) : interceptResponses(params, span())
        // The application changes the request object while the call is pending.
        params.tools = []

        await ctx.onResult(isChat
          ? chatBody('search', '{"q":"x"}')
          : { output: [{ type: 'function_call', call_id: 'call_r', name: 'search', arguments: '{"q":"x"}' }] })

        assert.deepStrictEqual(evaluate.firstCall.args[1].mcpServers, [{ ...mcpServer, tools: { search: 'search' } }])
        assert.strictEqual(await callTool(remote, { name: 'search', arguments: { q: 'x' } }, root), undefined)
        sinon.assert.calledOnce(evaluate)
      })
    }

    it('links no tool when the MCP kill switch is off', async () => {
      openai.disable()
      openai.enable({ evaluate }, true, true, false)
      const [tool] = listTools(remote, ['search'])
      const { span } = createTrace()
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', tool.inputSchema)],
      }, span())

      await ctx.onResult(chatBody('search', '{"q":"x"}'))

      assert.ok(!Object.hasOwn(evaluate.firstCall.args[0][1].tool_calls[0], 'mcp'))
      assert.strictEqual(Object.hasOwn(evaluate.firstCall.args[1], 'mcpServers'), false)
    })
  })
})
