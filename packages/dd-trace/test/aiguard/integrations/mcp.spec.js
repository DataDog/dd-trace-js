'use strict'

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const path = require('node:path')
const { promisify } = require('node:util')

const { channel, tracingChannel } = require('dc-polyfill')
const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

const { AIGuardAbortError } = require('../../../src/aiguard/errors')
const { linkMcpTools, recordListedTools } = require('../../../src/aiguard/integrations/mcp')
const { createClientServer } = require('../../../src/aiguard/mcp-servers')
const { SOURCE_AUTO } = require('../../../src/aiguard/tags')

const listToolsResultChannel = channel('dd-trace:mcp:listTools:result')
// The channels that the rewriter adds to @openai/agents-core.
const agentsServerConstructorChannels = {
  MCPServerStdio: tracingChannel('orchestrion:@openai/agents-core:MCPServerStdio_constructor'),
  MCPServerStreamableHttp: tracingChannel('orchestrion:@openai/agents-core:MCPServerStreamableHttp_constructor'),
  MCPServerSSE: tracingChannel('orchestrion:@openai/agents-core:MCPServerSSE_constructor'),
}
const mcpToFunctionToolChannel = tracingChannel('orchestrion:@openai/agents-core:mcpToFunctionTool')
// The channel that the rewriter adds to the mcpTool helper of @anthropic-ai/sdk.
const anthropicMcpToolChannel = tracingChannel('orchestrion:@anthropic-ai/sdk:mcpTool')
const anthropicInterceptChannel = channel('dd-trace:anthropic:messages:intercept')
const chatCompletionsInterceptChannel = channel('dd-trace:openai:chat.completions:intercept')
const responsesInterceptChannel = channel('dd-trace:openai:responses:intercept')

const OPENAI_OPTS = { block: true, source: SOURCE_AUTO, integration: 'openai' }
const ANTHROPIC_OPTS = { block: true, source: SOURCE_AUTO, integration: 'anthropic' }
const REMOTE_URL = 'https://user:secret@mcp.example.com/api/mcp?token=abc#frag'
// The sent URL: the path stays, and the user information, the query and the fragment go.
const REMOTE_SERVER_URL = 'https://mcp.example.com/api/mcp'
// The servers of each evaluation request get request-local IDs. A request with one server has mcp_1.
const REMOTE_SERVER_ID = 'mcp_1'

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
 * Creates a client transport, as the instrumentation publishes it.
 *
 * @param {object} transportInfo
 */
function createClient (transportInfo) {
  return { transport: { name: 'transport' }, transportInfo }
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
 * Creates an MCP server object of `@openai/agents`, as its rewritten constructor does.
 *
 * @param {keyof typeof agentsServerConstructorChannels} className
 * @param {object} options
 */
function createAgentsServer (className, options) {
  const ctx = { arguments: [options] }
  return agentsServerConstructorChannels[className].traceSync(() => {
    ctx.self = { options }
    return ctx.self
  }, ctx)
}

/**
 * Converts a listed tool as the rewritten mcpToFunctionTool of `@openai/agents` does: the function tool
 * gets a copy of the listed schema.
 *
 * @param {{ name: string, inputSchema: object }} mcpTool
 * @param {object} agentsServer
 * @param {string} [name] The model-visible name.
 */
function convertAgentsTool (mcpTool, agentsServer, name = mcpTool.name) {
  return mcpToFunctionToolChannel.traceSync(() => ({
    type: 'function',
    name,
    parameters: { ...mcpTool.inputSchema, required: [], additionalProperties: true },
  }), { arguments: [mcpTool, agentsServer, false, {}] })
}

const exec = promisify(execFile)

/**
 * @param {{ type?: string, function?: object }} tool
 */
function chatFunction (tool) {
  return tool.type === 'function' ? tool.function : undefined
}

/**
 * Links the request tools and fails the test when no tool links.
 *
 * @param {Parameters<typeof linkMcpTools>} args
 */
function mustLink (...args) {
  const link = linkMcpTools(...args)
  assert.ok(link)
  return link
}

/**
 * Converts a listed tool as the rewritten mcpTool helper of `@anthropic-ai/sdk` does: the tool gets a
 * copy of the listed schema.
 *
 * @param {{ name: string, inputSchema: object }} mcpTool
 */
function convertAnthropicTool (mcpTool) {
  return anthropicMcpToolChannel.traceSync(() => ({
    name: mcpTool.name,
    input_schema: { ...mcpTool.inputSchema, type: 'object', required: null },
  }), { arguments: [mcpTool, {}] })
}

describe('AIGuard MCP integration', () => {
  let evaluate
  let log
  let mcp
  let openai
  let anthropic

  beforeEach(() => {
    evaluate = sinon.stub().resolves({ action: 'ALLOW' })
    log = { debug: sinon.stub(), error: sinon.stub() }
    const evaluateModule = proxyquire('../../../src/aiguard/integrations/evaluate', { '../../log': log })
    mcp = proxyquire('../../../src/aiguard/integrations/mcp', { '../../log': log })
    // The OpenAI and Anthropic integrations link through the registry of the integration under test.
    const integrationStubs = { './evaluate': evaluateModule, './mcp': mcp }
    openai = proxyquire('../../../src/aiguard/integrations/openai', integrationStubs)
    anthropic = proxyquire('../../../src/aiguard/integrations/anthropic', integrationStubs)
    mcp.enable()
  })

  afterEach(() => {
    mcp.disable()
    openai.disable()
    anthropic.disable()
    sinon.restore()
  })

  it('unsubscribes when the integration is disabled', () => {
    const toolChannels = [
      ...Object.values(agentsServerConstructorChannels),
      mcpToFunctionToolChannel,
      anthropicMcpToolChannel,
    ]
    assert.ok(toolChannels.every(({ end }) => end.hasSubscribers))

    mcp.disable()

    assert.strictEqual(listToolsResultChannel.hasSubscribers, false)
    assert.ok(toolChannels.every(({ end }) => !end.hasSubscribers))
  })

  it('logs and contains a failure to record the listed tools', () => {
    mcp.disable()
    const failingCreateClientServer = sinon.stub().throws(new Error('unable to record'))
    mcp = proxyquire('../../../src/aiguard/integrations/mcp', {
      '../../log': log,
      '../mcp-servers': { createClientServer: failingCreateClientServer },
    })
    mcp.enable()

    listTools(createClient({ type: 'streamable_http', url: new URL(REMOTE_URL) }), ['search'])

    sinon.assert.calledOnce(failingCreateClientServer)
    sinon.assert.calledOnceWithExactly(
      log.debug,
      'AIGuard: unable to record the listed MCP tools: %s',
      'unable to record'
    )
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
     * Publishes an OpenAI chat completions intercept, with the span of the model request.
     *
     * @param {object} params
     */
    function interceptChat (params) {
      const ctx = { arguments: [params], tracingContext: { currentStore: { span: { name: 'openai.request' } } } }
      chatCompletionsInterceptChannel.publish(ctx)
      return ctx
    }

    /**
     * @param {object} params
     */
    function interceptResponses (params) {
      const ctx = { arguments: [params], tracingContext: { currentStore: { span: { name: 'openai.request' } } } }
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

    it('attaches the server to the model tool call', async () => {
      const [tool] = listTools(remote, ['search'])
      const params = { messages: [{ role: 'user', content: 'Find x' }], tools: [chatTool('search', tool.inputSchema)] }
      const body = chatBody('search', '{ "q": "x" }')
      const ctx = interceptChat(params)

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
    })

    it('numbers a hosted MCP call that has the name of a linked function tool as its own server', async () => {
      const [tool] = listTools(remote, ['search'])
      const ctx = interceptResponses({
        input: [
          { role: 'user', content: 'Find x' },
          { type: 'mcp_call', id: 'mcp_old', name: 'search', server_label: 'hosted', arguments: '{"q":"old"}' },
        ],
        tools: [
          { type: 'function', name: 'search', parameters: tool.inputSchema },
          { type: 'mcp', server_label: 'hosted', server_url: 'https://hosted.example.com/mcp' },
        ],
      })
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
    })

    it('links a chat completions tool call that has a function but no type', async () => {
      const [tool] = listTools(remote, ['search'])
      const ctx = interceptChat({
        messages: [
          { role: 'user', content: 'Find x' },
          { role: 'assistant', tool_calls: [{ id: 'call_untyped', function: { name: 'search', arguments: '{}' } }] },
        ],
        tools: [chatTool('search', tool.inputSchema)],
      })

      await ctx.beforeResult()

      assert.deepStrictEqual(evaluate.firstCall.args[0][1].tool_calls[0].mcp, { server_id: REMOTE_SERVER_ID })
    })

    it('links only the chat completions tool calls of function tools', async () => {
      const [tool] = listTools(remote, ['search'])
      const ctx = interceptChat({
        messages: [
          { role: 'user', content: 'Find x' },
          { role: 'assistant', tool_calls: [{ id: 'call_custom', type: 'custom', function: { name: 'search' } }] },
        ],
        tools: [chatTool('search', tool.inputSchema)],
      })

      await ctx.beforeResult()

      assert.ok(!Object.hasOwn(evaluate.firstCall.args[0][1].tool_calls[0], 'mcp'))
      assert.strictEqual(Object.hasOwn(evaluate.firstCall.args[1], 'mcpServers'), false)
    })

    it('does not link the tools of a server without a URL, a command or a name', async () => {
      const [tool] = listTools(createClient({ type: 'in_process' }), ['search'])
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', tool.inputSchema)],
      })

      await ctx.onResult(chatBody('search', '{"q":"x"}'))

      assert.ok(!Object.hasOwn(evaluate.firstCall.args[0][1].tool_calls[0], 'mcp'))
      assert.strictEqual(Object.hasOwn(evaluate.firstCall.args[1], 'mcpServers'), false)
    })

    it('maps a converted model name to the original tool of each client', async () => {
      const github = createClient({ type: 'streamable_http', url: new URL('https://github.example.com/mcp') })
      const jira = createClient({ type: 'stdio', command: 'uvx', args: ['mcp-example'] })
      const [githubSearch] = listTools(github, ['search'])
      const [jiraSearch] = listTools(jira, ['search'])
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('github__search', githubSearch.inputSchema), chatTool('jira-search', jiraSearch.inputSchema)],
      })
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
    })

    it('rejects with the block of a response that calls a listed tool', async () => {
      const [tool] = listTools(remote, ['search'])
      const block = new AIGuardAbortError('blocked', [], {}, [])
      evaluate.rejects(block)
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', tool.inputSchema)],
      })

      await assert.rejects(ctx.onResult(chatBody('search', '{"q":"x"}')), candidate => candidate === block)

      sinon.assert.calledOnce(evaluate)
      assert.deepStrictEqual(evaluate.firstCall.args[1].mcpServers, [{ ...mcpServer, tools: { search: 'search' } }])
    })

    it('gives one entry to two tool calls of one server, in the history and in the response', async () => {
      const [search, read] = listTools(remote, ['search', 'read'])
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
      })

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
        openai.disable()
        openai.enable({ evaluate }, true, stream, true)
        const [tool] = listTools(remote, ['search'])
        const runnerTool = {
          type: 'function',
          function: { name: 'search', parameters: tool.inputSchema, description: undefined, strict: undefined },
        }
        const ctx = interceptChat({
          messages: [{ role: 'user', content: 'Find x' }],
          tools: [runnerTool],
          tool_choice: 'auto',
          stream,
        })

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

        sinon.assert.calledOnce(evaluate)
        assert.deepStrictEqual(evaluate.firstCall.args[1].mcpServers, [{ ...mcpServer, tools: { search: 'search' } }])
      })
    }

    it('does not link a function tool with a copy of the listed schema', async () => {
      const [tool] = listTools(remote, ['search'])
      const params = {
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', structuredClone(tool.inputSchema))],
      }
      const ctx = interceptChat(params)

      await ctx.beforeResult()
      await ctx.onResult(chatBody('search', '{"q":"x"}'))

      sinon.assert.calledTwice(evaluate)
      assert.strictEqual(Object.hasOwn(evaluate.firstCall.args[1], 'mcpServers'), false)
      assert.strictEqual(Object.hasOwn(evaluate.secondCall.args[1], 'mcpServers'), false)
      assert.ok(!Object.hasOwn(evaluate.secondCall.args[0][1].tool_calls[0], 'mcp'))
    })

    it('attaches the servers of the MCP tool calls in the input history', async () => {
      const [tool] = listTools(remote, ['search'])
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
      const ctx = interceptChat(params)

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
      const params = { messages: [{ role: 'user', content: 'Find x' }], tools: [chatTool('search', tool.inputSchema)] }
      const body = chatBody('search', '{"q":"x"}')
      const paramsSnapshot = structuredClone(params)
      const bodySnapshot = structuredClone(body)
      const ctx = interceptChat(params)

      await ctx.beforeResult()
      await ctx.onResult(body)

      assert.deepStrictEqual(params, paramsSnapshot)
      assert.deepStrictEqual(body, bodySnapshot)
      assert.strictEqual(params.tools[0].function.parameters, tool.inputSchema)
    })

    it('links the tool calls of a streamed chat completion that it analyzes', async () => {
      const [tool] = listTools(remote, ['search'])
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', tool.inputSchema)],
        stream: true,
      })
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

      sinon.assert.calledOnce(evaluate)
      assert.deepStrictEqual(evaluate.firstCall.args[0][1].tool_calls[0].mcp, { server_id: REMOTE_SERVER_ID })
    })

    for (const stream of [false, true]) {
      it(`links the function calls of a ${stream ? 'streamed ' : ''}Responses API output`, async () => {
        const [tool] = listTools(remote, ['search'])
        const params = {
          input: 'Find x',
          tools: [{ type: 'function', name: 'srv_search', parameters: tool.inputSchema }],
          stream,
        }
        const response = {
          output: [{ type: 'function_call', call_id: 'call_r', name: 'srv_search', arguments: '{"q":"x"}' }],
        }
        const ctx = interceptResponses(params)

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
      })
    }

    it('passes the servers of each evaluation, by the index of its conversation', async () => {
      const evaluateModule = proxyquire('../../../src/aiguard/integrations/evaluate', { '../../log': log })
      const conversation = [{ role: 'assistant', content: 'second' }]
      const servers = [{ ...mcpServer, tools: { search: 'search' } }]
      const skipped = [{ ...mcpServer, tools: { read: 'read' } }]

      const result = evaluateModule.evaluate(undefined, { evaluate }, [[], conversation], OPENAI_OPTS, [
        { mcpServers: skipped },
        { mcpServers: servers },
      ])

      assert.strictEqual(await result, undefined)
      sinon.assert.calledOnceWithExactly(evaluate, conversation, { ...OPENAI_OPTS, mcpServers: servers })
    })

    for (const api of ['chat completions', 'Responses API']) {
      it(`links the ${api} tools that the request has when the call starts`, async () => {
        const [tool] = listTools(remote, ['search'])
        const isChat = api === 'chat completions'
        const params = isChat
          ? { messages: [{ role: 'user', content: 'Find x' }], tools: [chatTool('search', tool.inputSchema)] }
          : { input: 'Find x', tools: [{ type: 'function', name: 'search', parameters: tool.inputSchema }] }
        const ctx = isChat ? interceptChat(params) : interceptResponses(params)
        // The application changes the request object while the call is pending.
        params.tools = []

        await ctx.onResult(isChat
          ? chatBody('search', '{"q":"x"}')
          : { output: [{ type: 'function_call', call_id: 'call_r', name: 'search', arguments: '{"q":"x"}' }] })

        assert.deepStrictEqual(evaluate.firstCall.args[1].mcpServers, [{ ...mcpServer, tools: { search: 'search' } }])
      })
    }

    it('links no tool when the MCP kill switch is off', async () => {
      openai.disable()
      openai.enable({ evaluate }, true, true, false)
      const [tool] = listTools(remote, ['search'])
      const ctx = interceptChat({
        messages: [{ role: 'user', content: 'Find x' }],
        tools: [chatTool('search', tool.inputSchema)],
      })

      await ctx.onResult(chatBody('search', '{"q":"x"}'))

      assert.ok(!Object.hasOwn(evaluate.firstCall.args[0][1].tool_calls[0], 'mcp'))
      assert.strictEqual(Object.hasOwn(evaluate.firstCall.args[1], 'mcpServers'), false)
    })

    describe('of the MCP servers of @openai/agents', () => {
      const stdioOptions = { name: 'local-files', command: 'npx', args: ['-y', 'pkg', '--token', 'secret'] }

      /**
       * Converts the listed tool of an agents server, and evaluates a model response that calls it.
       *
       * @param {object} agentsServer
       * @param {string} [name] The model-visible name.
       */
      async function callAgentsTool (agentsServer, name) {
        const mcpTool = { name: 'search', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }
        const functionTool = convertAgentsTool(mcpTool, agentsServer, name)
        const ctx = interceptChat({
          messages: [{ role: 'user', content: 'Find x' }],
          tools: [chatTool(functionTool.name, functionTool.parameters)],
        })
        await ctx.onResult(chatBody(functionTool.name, '{"q":"x"}'))
      }

      for (const [className, options, server] of [
        ['MCPServerStdio', stdioOptions, { transport: 'stdio', command: 'npx', args: ['pkg'] }],
        [
          'MCPServerStreamableHttp',
          { name: 'local-files', url: REMOTE_URL },
          { transport: 'streamable_http', url: REMOTE_SERVER_URL },
        ],
        ['MCPServerSSE', { name: 'local-files', url: REMOTE_URL }, { transport: 'sse', url: REMOTE_SERVER_URL }],
      ]) {
        it(`links the function tool to the ${className} server, with its configured name`, async () => {
          await callAgentsTool(createAgentsServer(className, options))

          sinon.assert.calledOnce(evaluate)
          assert.deepStrictEqual(evaluate.firstCall.args[0][1].tool_calls[0].mcp, { server_id: 'mcp_1' })
          assert.deepStrictEqual(evaluate.firstCall.args[1].mcpServers, [{
            id: 'mcp_1',
            managed_by: 'client',
            name: 'local-files',
            ...server,
            tools: { search: 'search' },
          }])
        })
      }

      it('splits the full command of a stdio server', async () => {
        await callAgentsTool(createAgentsServer('MCPServerStdio', { fullCommand: 'npx -y pkg --token secret' }))

        assert.deepStrictEqual(evaluate.firstCall.args[1].mcpServers, [{
          id: 'mcp_1',
          managed_by: 'client',
          transport: 'stdio',
          command: 'npx',
          args: ['pkg'],
          tools: { search: 'search' },
        }])
      })

      it('maps the model-visible name of the function tool to the original tool', async () => {
        await callAgentsTool(createAgentsServer('MCPServerStdio', stdioOptions), 'mcp_local_files__search')

        assert.deepStrictEqual(evaluate.firstCall.args[1].mcpServers[0].tools, { mcp_local_files__search: 'search' })
      })

      for (const name of [undefined, '']) {
        it(`sends no name for the name ${JSON.stringify(name)}, for which @openai/agents makes one`, async () => {
          await callAgentsTool(createAgentsServer('MCPServerStdio', { ...stdioOptions, name }))

          const [server] = evaluate.firstCall.args[1].mcpServers
          assert.strictEqual(server.command, 'npx')
          assert.ok(!Object.hasOwn(server, 'name'))
        })
      }

      it('links a server that only its configured name identifies', async () => {
        const options = { name: 'atlassian', url: 'http://bücher.example/mcp' }

        await callAgentsTool(createAgentsServer('MCPServerStreamableHttp', options))

        assert.deepStrictEqual(evaluate.firstCall.args[1].mcpServers, [{
          id: 'mcp_1',
          managed_by: 'client',
          transport: 'streamable_http',
          name: 'atlassian',
          tools: { search: 'search' },
        }])
      })

      it('does not link the function tool of a server that nothing identifies', async () => {
        await callAgentsTool(createAgentsServer('MCPServerStreamableHttp', { url: 'http://bücher.example/mcp' }))

        assert.ok(!Object.hasOwn(evaluate.firstCall.args[0][1].tool_calls[0], 'mcp'))
        assert.ok(!Object.hasOwn(evaluate.firstCall.args[1], 'mcpServers'))
      })

      it('does not link the function tool of a server object that it did not see constructed', async () => {
        await callAgentsTool({ name: 'local-files' })

        assert.ok(!Object.hasOwn(evaluate.firstCall.args[0][1].tool_calls[0], 'mcp'))
        assert.ok(!Object.hasOwn(evaluate.firstCall.args[1], 'mcpServers'))
      })

      it('keeps the error of a failed constructor', () => {
        const failure = new Error('Invalid fullCommand')

        assert.throws(() => agentsServerConstructorChannels.MCPServerStdio.traceSync(() => { throw failure }, {
          arguments: [{ fullCommand: '' }],
        }), error => error === failure)
        sinon.assert.notCalled(log.debug)
      })

      it('keeps the error of a failed conversion', () => {
        const agentsServer = createAgentsServer('MCPServerStdio', stdioOptions)
        const failure = new Error('conversion failed')

        assert.throws(() => mcpToFunctionToolChannel.traceSync(() => { throw failure }, {
          arguments: [{ name: 'search', inputSchema: {} }, agentsServer, false, {}],
        }), error => error === failure)
        sinon.assert.notCalled(log.debug)
      })

      it('logs and contains a failure to build the server of a new server object', () => {
        mcp.disable()
        mcp = proxyquire('../../../src/aiguard/integrations/mcp', {
          '../../log': log,
          '../mcp-servers': { createClientServer: sinon.stub().throws(new Error('createClientServer failed')) },
        })
        mcp.enable()

        const agentsServer = createAgentsServer('MCPServerStdio', stdioOptions)

        assert.deepStrictEqual(agentsServer, { options: stdioOptions })
        sinon.assert.calledOnceWithExactly(
          log.debug,
          'AIGuard: unable to read the MCP server of @openai/agents: %s',
          'createClientServer failed'
        )
      })

      it('logs and contains a failure to record the function tool', () => {
        const functionTool = { type: 'function', name: 'search', parameters: {} }

        // A context without arguments makes the subscriber throw while it reads them.
        const result = mcpToFunctionToolChannel.traceSync(() => functionTool, {})

        assert.strictEqual(result, functionTool)
        sinon.assert.calledOnceWithExactly(
          log.debug,
          'AIGuard: unable to record the MCP tool of @openai/agents: %s',
          sinon.match.string
        )
      })
    })

    describe('of Anthropic requests', () => {
      const anthropicSpan = { name: 'anthropic.request' }
      const anthropicOpts = { ...ANTHROPIC_OPTS, childOf: anthropicSpan }

      beforeEach(() => {
        anthropic.enable({ evaluate }, true, true, true)
      })

      /**
       * Publishes an Anthropic messages intercept, with the span of the model request.
       *
       * @param {object} params
       */
      function interceptMessages (params) {
        const ctx = { arguments: [params], tracingContext: { currentStore: { span: anthropicSpan } } }
        anthropicInterceptChannel.publish(ctx)
        return ctx
      }

      /**
       * @param {string} name
       * @param {object} input
       */
      function toolUseBody (name, input) {
        return { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name, input }] }
      }

      const toolCall = {
        role: 'assistant',
        tool_calls: [{
          id: 'toolu_1',
          function: { name: 'search', arguments: '{"q":"x"}' },
          mcp: { server_id: REMOTE_SERVER_ID },
        }],
      }

      it('attaches the server to the tool call of a custom tool with the listed schema', async () => {
        const [tool] = listTools(remote, ['search'])
        const body = toolUseBody('search', { q: 'x' })
        const ctx = interceptMessages({
          messages: [{ role: 'user', content: 'Find x' }],
          tools: [{ name: 'search', input_schema: tool.inputSchema }],
        })

        assert.strictEqual(await ctx.onResult(body), body)

        sinon.assert.calledOnceWithExactly(evaluate, [{ role: 'user', content: 'Find x' }, toolCall], {
          ...anthropicOpts,
          mcpServers: [{ ...mcpServer, tools: { search: 'search' } }],
        })
      })

      it('attaches the server to the tool call of a tool that the mcpTool helper made', async () => {
        const [listed] = listTools(remote, ['search'])
        const ctx = interceptMessages({
          messages: [{ role: 'user', content: 'Find x' }],
          tools: [convertAnthropicTool(listed)],
        })

        await ctx.onResult(toolUseBody('search', { q: 'x' }))

        assert.deepStrictEqual(evaluate.firstCall.args[0][1], toolCall)
        assert.deepStrictEqual(evaluate.firstCall.args[1].mcpServers, [{ ...mcpServer, tools: { search: 'search' } }])
      })

      it('attaches the server to the tool calls of the input history', async () => {
        const [tool] = listTools(remote, ['search'])
        const ctx = interceptMessages({
          messages: [
            { role: 'user', content: 'Find x' },
            toolUseBody('search', { q: 'x' }),
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'found' }] },
          ],
          tools: [{ type: 'custom', name: 'search', input_schema: tool.inputSchema }],
        })

        await ctx.beforeResult()

        assert.deepStrictEqual(evaluate.firstCall.args[0][1], toolCall)
        assert.deepStrictEqual(evaluate.firstCall.args[1].mcpServers, [{ ...mcpServer, tools: { search: 'search' } }])
      })

      it('links a custom tool with a null type', async () => {
        const [tool] = listTools(remote, ['search'])
        const ctx = interceptMessages({
          messages: [{ role: 'user', content: 'Find x' }],
          tools: [{ type: null, name: 'search', input_schema: tool.inputSchema }],
        })

        await ctx.onResult(toolUseBody('search', { q: 'x' }))

        assert.deepStrictEqual(evaluate.firstCall.args[0][1], toolCall)
      })

      it('links the tool call of a streamed response that it analyzes', async () => {
        const [tool] = listTools(remote, ['search'])
        const ctx = interceptMessages({
          messages: [{ role: 'user', content: 'Find x' }],
          tools: [{ name: 'search', input_schema: tool.inputSchema }],
          stream: true,
        })
        const stream = await ctx.onResult(new FakeStream([
          { type: 'message_start', message: { role: 'assistant', content: [] } },
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'search' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"q":"x"}' } },
        ]))

        assert.ok(stream instanceof FakeStream)
        sinon.assert.calledOnceWithExactly(evaluate, [{ role: 'user', content: 'Find x' }, toolCall], {
          ...anthropicOpts,
          mcpServers: [{ ...mcpServer, tools: { search: 'search' } }],
        })
      })

      it('links only custom tools', async () => {
        const [tool] = listTools(remote, ['search'])
        const ctx = interceptMessages({
          messages: [{ role: 'user', content: 'Find x' }],
          tools: [{ type: 'web_search_20250305', name: 'search', input_schema: tool.inputSchema }],
        })

        await ctx.onResult(toolUseBody('search', { q: 'x' }))

        assert.ok(!Object.hasOwn(evaluate.firstCall.args[0][1].tool_calls[0], 'mcp'))
        assert.deepStrictEqual(evaluate.firstCall.args[1], anthropicOpts)
      })

      it('links no tool when the MCP kill switch is off', async () => {
        anthropic.disable()
        anthropic.enable({ evaluate }, true, true, false)
        const [tool] = listTools(remote, ['search'])
        const ctx = interceptMessages({
          messages: [{ role: 'user', content: 'Find x' }],
          tools: [{ name: 'search', input_schema: tool.inputSchema }],
        })

        await ctx.onResult(toolUseBody('search', { q: 'x' }))

        assert.ok(!Object.hasOwn(evaluate.firstCall.args[0][1].tool_calls[0], 'mcp'))
        assert.deepStrictEqual(evaluate.firstCall.args[1], anthropicOpts)
      })

      it('keeps the error of a failed mcpTool call', () => {
        const failure = new TypeError('inputSchema is undefined')

        assert.throws(() => anthropicMcpToolChannel.traceSync(() => { throw failure }, {
          arguments: [{ name: 'search' }, {}],
        }), error => error === failure)
        sinon.assert.notCalled(log.debug)
      })

      it('does not link a copy of a schema that no client listed', async () => {
        const unlisted = { name: 'search', inputSchema: { type: 'object' } }
        const ctx = interceptMessages({
          messages: [{ role: 'user', content: 'Find x' }],
          tools: [convertAnthropicTool(unlisted)],
        })

        await ctx.onResult(toolUseBody('search', { q: 'x' }))

        assert.deepStrictEqual(evaluate.firstCall.args[1], anthropicOpts)
      })

      it('logs and contains a failure to record the tool that the mcpTool helper made', () => {
        const tool = { name: 'search', input_schema: {} }

        // A context without arguments makes the subscriber throw while it reads them.
        const result = anthropicMcpToolChannel.traceSync(() => tool, {})

        assert.strictEqual(result, tool)
        sinon.assert.calledOnceWithExactly(
          log.debug,
          'AIGuard: unable to record the MCP tool of @anthropic-ai/sdk: %s',
          sinon.match.string
        )
      })
    })
  })

  describe('listed tool registry', () => {
    const server = /** @type {import('../../../src/aiguard/mcp-servers').ClientServer} */ (
      createClientServer({ type: 'streamable_http', url: 'https://mcp.example.com/mcp' })
    )

    /**
     * @param {string} name
     */
    function listTool (name) {
      const tool = { name, inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }
      recordListedTools(server, [tool])
      return tool
    }

    it('links a function tool by the identity of its parameters only', () => {
      const listed = listTool('search')

      const byName = linkMcpTools([
        { type: 'function', function: { name: 'search', parameters: { ...listed.inputSchema } } },
      ], chatFunction)
      const bySchema = mustLink([
        { type: 'function', function: { name: 'srv__search', parameters: listed.inputSchema } },
      ], chatFunction)

      assert.strictEqual(byName, undefined)
      assert.strictEqual(bySchema.get('srv__search')?.server, server)
      assert.strictEqual(bySchema.get('srv__search')?.originalName, 'search')
      assert.strictEqual(bySchema.get('search'), undefined)
    })

    it('ignores listed tools without a server, a name or a schema', () => {
      const schema = { type: 'object' }
      recordListedTools(undefined, [{ name: 'search', inputSchema: schema }])
      recordListedTools(server, [{ name: 'search' }, { inputSchema: schema }, null])

      const link = linkMcpTools([
        { type: 'function', function: { name: 'search', parameters: schema } },
        null,
        'not a tool',
      ], chatFunction)

      assert.strictEqual(link, undefined)
    })

    it('keeps no transport alive through the listed schemas', async function () {
      this.timeout(10000)
      const fixture = path.join(__dirname, '../fixtures/mcp-client-retention.js')

      const { stdout, stderr } = await exec(process.execPath, ['--expose-gc', fixture], { timeout: 7000 })

      assert.strictEqual(stdout, '')
      assert.strictEqual(stderr, '')
    })
  })
})
