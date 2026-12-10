'use strict'

const assert = require('node:assert/strict')

const { channel } = require('dc-polyfill')
const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

const { AIGuardAbortError, AIGuardClientError } = require('../../../src/aiguard/errors')
const { SOURCE_AUTO } = require('../../../src/aiguard/tags')

const callToolInterceptChannel = channel('dd-trace:mcp:callTool:intercept')

const MCP_OPTS = { block: true, source: SOURCE_AUTO, integration: 'mcp' }
const REMOTE_URL = 'https://user:secret@mcp.example.com/api/mcp?token=abc#frag'
// The sent URL: the path stays, and the user information, the query and the fragment go.
const REMOTE_SERVER_URL = 'https://mcp.example.com/api/mcp'
// The servers of each evaluation request get request-local IDs. A request with one server has mcp_1.
const REMOTE_SERVER_ID = 'mcp_1'
const LOCAL_ID = /^dd_mcp_[0-9a-f]{32}$/

/**
 * Creates a client with its transport, as the instrumentation publishes them.
 *
 * @param {object} transportInfo
 */
function createClient (transportInfo) {
  return { client: { name: 'client' }, transport: { name: 'transport' }, transportInfo }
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
 * Publishes a callTool intercept and runs its hook.
 *
 * @param {ReturnType<typeof createClient>} mcpClient
 * @param {object} params
 */
function callTool (mcpClient, params) {
  /** @type {{ beforeCall?: () => Promise<unknown>|undefined, [key: string]: unknown }} */
  const ctx = { ...mcpClient, arguments: [params] }
  callToolInterceptChannel.publish(ctx)
  const { beforeCall } = ctx
  assert.ok(beforeCall, 'the integration installs a beforeCall hook')
  return beforeCall()
}

describe('AIGuard MCP integration', () => {
  let evaluate
  let log
  let mcp

  beforeEach(() => {
    evaluate = sinon.stub().resolves({ action: 'ALLOW' })
    log = { debug: sinon.stub(), error: sinon.stub() }
    const evaluateModule = proxyquire('../../../src/aiguard/integrations/evaluate', { '../../log': log })
    mcp = proxyquire('../../../src/aiguard/integrations/mcp', { '../../log': log, './evaluate': evaluateModule })
    mcp.enable({ evaluate }, true)
  })

  afterEach(() => {
    mcp.disable()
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

    it('unsubscribes when the integration is disabled', () => {
      mcp.disable()

      assert.strictEqual(callToolInterceptChannel.hasSubscribers, false)
    })
  })
})
