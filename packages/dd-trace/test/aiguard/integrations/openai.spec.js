'use strict'

const assert = require('node:assert/strict')

const { channel } = require('dc-polyfill')
const { afterEach, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')

const { openai } = require('../../../src/aiguard/integrations')
const { SOURCE_AUTO } = require('../../../src/aiguard/tags')

const chatCompletionsInterceptChannel = channel('dd-trace:openai:chat.completions:intercept')
const responsesInterceptChannel = channel('dd-trace:openai:responses:intercept')

const EVAL_OPTS = { block: true, source: SOURCE_AUTO, integration: 'openai' }

const SERIALIZED_BODIES = [
  ['string', JSON.stringify],
  ['Buffer', value => Buffer.from(JSON.stringify(value))],
]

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

function readStream (stream) {
  const chunks = []
  const iterator = stream[Symbol.asyncIterator]()

  function readAll () {
    return iterator.next().then(({ done, value }) => {
      if (done) return chunks
      chunks.push(value)
      return readAll()
    })
  }

  return readAll()
}

describe('AIGuard OpenAI integration', () => {
  let evaluate

  beforeEach(() => {
    evaluate = sinon.stub().resolves()
    openai.enable({ evaluate }, true, true)
  })

  afterEach(() => {
    openai.disable()
    sinon.restore()
  })

  /**
   * Publishes what the instrumentation publishes, and returns the callbacks it installed.
   *
   * @param {object} interceptChannel
   * @param {object} payload
   * @returns {object}
   */
  function intercept (interceptChannel, payload) {
    const ctx = { ...payload }
    interceptChannel.publish(ctx)
    return ctx
  }

  for (const [name, interceptChannel, args, body] of [
    [
      'chat.completions',
      chatCompletionsInterceptChannel,
      [{ messages: [{ role: 'user', content: 'Hello' }] }],
      { choices: [{ message: { role: 'assistant', content: 'Hi' } }] },
    ],
    [
      'responses',
      responsesInterceptChannel,
      [{ input: 'Hello' }],
      { output: [{ type: 'message', role: 'assistant', content: 'Hi' }] },
    ],
  ]) {
    it(`skips ${name} callbacks after the integration is disabled`, () => {
      const ctx = intercept(interceptChannel, { arguments: args })
      openai.disable()

      assert.strictEqual(ctx.beforeResult(), undefined)
      assert.strictEqual(ctx.onResult(body), body)
      sinon.assert.notCalled(evaluate)
    })
  }

  describe('chat.completions', () => {
    const args = [{ messages: [{ role: 'user', content: 'Hello' }] }]

    it('installs both callbacks for a guarded call', () => {
      const ctx = intercept(chatCompletionsInterceptChannel, { arguments: args })

      assert.strictEqual(typeof ctx.beforeResult, 'function')
      assert.strictEqual(typeof ctx.onResult, 'function')
      sinon.assert.notCalled(evaluate)
    })

    it('evaluates the input when beforeResult runs', async () => {
      const ctx = intercept(chatCompletionsInterceptChannel, { arguments: args })

      await ctx.beforeResult()

      sinon.assert.calledOnceWithExactly(evaluate, [{ role: 'user', content: 'Hello' }], EVAL_OPTS)
    })

    it('derives childOf from the operation context span', async () => {
      const span = { fake: 'openai.request span' }
      const ctx = intercept(chatCompletionsInterceptChannel, {
        arguments: args,
        tracingContext: { currentStore: { span } },
      })

      await ctx.beforeResult()

      sinon.assert.calledOnceWithExactly(evaluate, [{ role: 'user', content: 'Hello' }], {
        ...EVAL_OPTS,
        childOf: span,
      })
    })

    it('evaluates the input only once however often beforeResult runs', async () => {
      const ctx = intercept(chatCompletionsInterceptChannel, { arguments: args })

      await ctx.beforeResult()
      await ctx.beforeResult()

      sinon.assert.calledOnce(evaluate)
    })

    it('rejects beforeResult with the original AIGuardAbortError', async () => {
      const err = Object.assign(new Error('blocked'), { name: 'AIGuardAbortError' })
      evaluate.rejects(err)
      const ctx = intercept(chatCompletionsInterceptChannel, { arguments: args })

      await assert.rejects(() => ctx.beforeResult(), e => e === err)
    })

    it('rejects beforeResult when evaluation throws synchronously', async () => {
      const err = Object.assign(new Error('blocked'), { name: 'AIGuardAbortError' })
      evaluate.throws(err)
      const ctx = intercept(chatCompletionsInterceptChannel, { arguments: args })

      await assert.rejects(() => ctx.beforeResult(), e => e === err)
    })

    it('fails open when evaluation errors unexpectedly', async () => {
      evaluate.rejects(new Error('service unavailable'))
      const ctx = intercept(chatCompletionsInterceptChannel, { arguments: args })

      await ctx.beforeResult()
    })

    it('fails open when evaluation throws unexpectedly and synchronously', async () => {
      evaluate.throws(new Error('service unavailable'))
      const ctx = intercept(chatCompletionsInterceptChannel, { arguments: args })

      // Resolving rather than rejecting is what lets the call through.
      await ctx.beforeResult()
    })

    it('evaluates every output choice independently and returns the body', async () => {
      const body = {
        choices: [
          { message: { role: 'assistant', content: 'one' } },
          { message: { role: 'assistant', content: 'two' } },
        ],
      }
      const ctx = intercept(chatCompletionsInterceptChannel, { arguments: args })

      assert.strictEqual(await ctx.onResult(body), body)

      assert.strictEqual(evaluate.callCount, 2)
      assert.deepStrictEqual(evaluate.firstCall.args[0], [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'one' },
      ])
      assert.deepStrictEqual(evaluate.secondCall.args[0], [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'two' },
      ])
    })

    it('evaluates the output with the input messages of the call, not those added while it is pending', async () => {
      const params = { messages: [{ role: 'user', content: 'Hello' }] }
      const ctx = intercept(chatCompletionsInterceptChannel, { arguments: [params] })
      params.messages.push({ role: 'user', content: 'Added later' })

      await ctx.onResult({ choices: [{ message: { role: 'assistant', content: 'Hi' } }] })

      assert.deepStrictEqual(evaluate.firstCall.args[0], [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi' },
      ])
    })

    it('evaluates the output once however many readers observe it', async () => {
      const body = { choices: [{ message: { role: 'assistant', content: 'Hi' } }] }
      const ctx = intercept(chatCompletionsInterceptChannel, { arguments: args })

      // Awaiting the same APIPromise twice runs `parse`, and so `onResult`, twice.
      assert.strictEqual(await ctx.onResult(body), body)
      assert.strictEqual(await ctx.onResult(body), body)

      sinon.assert.calledOnce(evaluate)
    })

    it('rejects onResult when the output is denied', async () => {
      const err = Object.assign(new Error('blocked'), { name: 'AIGuardAbortError' })
      evaluate.rejects(err)
      const ctx = intercept(chatCompletionsInterceptChannel, { arguments: args })

      await assert.rejects(
        () => ctx.onResult({ choices: [{ message: { role: 'assistant', content: 'bad' } }] }),
        e => e === err
      )
    })

    it('delivers the body when the output conversion throws', async () => {
      const ctx = intercept(chatCompletionsInterceptChannel, { arguments: args })
      const body = { get choices () { throw new Error('unexpected payload') } }

      assert.strictEqual(await ctx.onResult(body), body)
      sinon.assert.notCalled(evaluate)
    })

    it('returns the body untouched when it carries no output messages', () => {
      const body = { choices: [] }
      const ctx = intercept(chatCompletionsInterceptChannel, { arguments: args })

      assert.strictEqual(ctx.onResult(body), body)
      sinon.assert.notCalled(evaluate)
    })

    it('evaluates the body that the request options send instead of the first argument', async () => {
      const sent = { role: 'user', content: 'Sent' }
      const body = { choices: [{ message: { role: 'assistant', content: 'Hi' } }] }
      const ctx = intercept(chatCompletionsInterceptChannel, {
        arguments: [{ messages: [{ role: 'user', content: 'Hello' }] }, { body: { messages: [sent] } }],
      })

      await ctx.beforeResult()
      await ctx.onResult(body)

      sinon.assert.calledTwice(evaluate)
      sinon.assert.calledWithExactly(evaluate.firstCall, [sent], EVAL_OPTS)
      sinon.assert.calledWithExactly(evaluate.secondCall, [sent, { role: 'assistant', content: 'Hi' }], EVAL_OPTS)
    })

    for (const [type, serialize] of SERIALIZED_BODIES) {
      it(`evaluates a ${type} body that the request options send`, async () => {
        const sent = { role: 'user', content: 'Sent' }
        const body = { choices: [{ message: { role: 'assistant', content: 'Hi' } }] }
        const ctx = intercept(chatCompletionsInterceptChannel, {
          arguments: [args[0], { body: serialize({ messages: [sent] }) }],
        })

        await ctx.beforeResult()
        await ctx.onResult(body)

        sinon.assert.calledTwice(evaluate)
        sinon.assert.calledWithExactly(evaluate.firstCall, [sent], EVAL_OPTS)
        sinon.assert.calledWithExactly(evaluate.secondCall, [sent, { role: 'assistant', content: 'Hi' }], EVAL_OPTS)
      })
    }

    it('installs no callbacks when the body that the request options send is not JSON', () => {
      const ctx = intercept(chatCompletionsInterceptChannel, { arguments: [args[0], { body: '{"messages":' }] })

      assert.ok(!Object.hasOwn(ctx, 'beforeResult'))
      assert.ok(!Object.hasOwn(ctx, 'onResult'))
    })

    it('evaluates the output with the input messages of the request when the call started', async () => {
      const request = { messages: [{ role: 'user', content: 'Hello' }] }
      const body = { choices: [{ message: { role: 'assistant', content: 'Hi' } }] }
      const ctx = intercept(chatCompletionsInterceptChannel, { arguments: [request] })

      request.messages.push({ role: 'user', content: 'Changed' })
      await ctx.onResult(body)

      sinon.assert.calledOnceWithExactly(evaluate, [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi' },
      ], EVAL_OPTS)
    })

    it('installs no callbacks when there are no input messages', () => {
      const ctx = intercept(chatCompletionsInterceptChannel, { arguments: [{}] })

      assert.strictEqual(ctx.beforeResult, undefined)
      assert.strictEqual(ctx.onResult, undefined)
    })

    it('normalizes and blocks a non-streamed custom tool call response without mutating the body', async () => {
      const err = Object.assign(new Error('blocked'), { name: 'AIGuardAbortError' })
      evaluate.rejects(err)
      const body = Object.freeze({
        choices: Object.freeze([Object.freeze({
          message: Object.freeze({
            role: 'assistant',
            content: null,
            tool_calls: Object.freeze([Object.freeze({
              id: 'call_custom_1',
              type: 'custom',
              custom: Object.freeze({ name: 'code_exec', input: 'rm -rf /' }),
            })]),
          }),
        })]),
      })
      const snapshot = structuredClone(body)
      const ctx = intercept(chatCompletionsInterceptChannel, { arguments: args })

      await assert.rejects(() => ctx.onResult(body), e => e === err)

      assert.deepStrictEqual(body, snapshot)
      sinon.assert.calledOnceWithExactly(evaluate, [
        { role: 'user', content: 'Hello' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'call_custom_1',
            function: { name: 'code_exec', arguments: 'rm -rf /' },
          }],
        },
      ], EVAL_OPTS)
    })

    it('normalizes custom tool calls in follow-up request history and blocks denied tool results', async () => {
      const err = Object.assign(new Error('blocked'), { name: 'AIGuardAbortError' })
      evaluate.rejects(err)
      const request = Object.freeze({
        messages: Object.freeze([
          Object.freeze({ role: 'user', content: 'Run check' }),
          Object.freeze({
            role: 'assistant',
            content: null,
            tool_calls: Object.freeze([Object.freeze({
              id: 'call_custom_1',
              type: 'custom',
              custom: Object.freeze({ name: 'code_exec', input: 'cat /etc/passwd' }),
            })]),
          }),
          Object.freeze({ role: 'tool', tool_call_id: 'call_custom_1', content: 'root:x:0:0:' }),
        ]),
      })
      const snapshot = structuredClone(request)
      const ctx = intercept(chatCompletionsInterceptChannel, { arguments: [request] })

      await assert.rejects(() => ctx.beforeResult(), e => e === err)

      assert.deepStrictEqual(request, snapshot)
      sinon.assert.calledOnceWithExactly(evaluate, [
        { role: 'user', content: 'Run check' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'call_custom_1',
            function: { name: 'code_exec', arguments: 'cat /etc/passwd' },
          }],
        },
        { role: 'tool', tool_call_id: 'call_custom_1', content: 'root:x:0:0:' },
      ], EVAL_OPTS)
    })
  })

  describe('responses', () => {
    const response = { output: [{ type: 'message', role: 'assistant', content: 'Hi' }] }

    for (const [type, serialize] of SERIALIZED_BODIES) {
      it(`evaluates a ${type} body that the request options send`, async () => {
        const ctx = intercept(responsesInterceptChannel, {
          arguments: [{ input: 'Hello' }, { body: serialize({ input: 'Sent' }) }],
        })

        await ctx.beforeResult()
        await ctx.onResult(response)

        sinon.assert.calledTwice(evaluate)
        sinon.assert.calledWithExactly(evaluate.firstCall, [{ role: 'user', content: 'Sent' }], EVAL_OPTS)
        sinon.assert.calledWithExactly(evaluate.secondCall, [
          { role: 'user', content: 'Sent' },
          { role: 'assistant', content: 'Hi' },
        ], EVAL_OPTS)
      })
    }

    it('installs no callbacks when the body that the request options send is not JSON', () => {
      const ctx = intercept(responsesInterceptChannel, {
        arguments: [{ input: 'Hello' }, { body: Buffer.from('{"input":') }],
      })

      assert.ok(!Object.hasOwn(ctx, 'beforeResult'))
      assert.ok(!Object.hasOwn(ctx, 'onResult'))
    })

    it('evaluates the input messages', async () => {
      const ctx = intercept(responsesInterceptChannel, {
        arguments: [{ instructions: 'Be concise', input: 'Hello' }],
      })

      await ctx.beforeResult()

      sinon.assert.calledOnceWithExactly(evaluate, [
        { role: 'developer', content: 'Be concise' },
        { role: 'user', content: 'Hello' },
      ], EVAL_OPTS)
    })

    it('evaluates the output as one conversation', async () => {
      const body = { output: [{ type: 'message', role: 'assistant', content: 'Hi' }] }
      const ctx = intercept(responsesInterceptChannel, { arguments: [{ input: 'Hello' }] })

      assert.strictEqual(await ctx.onResult(body), body)

      sinon.assert.calledOnceWithExactly(evaluate, [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi' },
      ], EVAL_OPTS)
    })

    it('evaluates the output once however many readers observe it', async () => {
      const body = { output: [{ type: 'message', role: 'assistant', content: 'Hi' }] }
      const ctx = intercept(responsesInterceptChannel, { arguments: [{ input: 'Hello' }] })

      assert.strictEqual(await ctx.onResult(body), body)
      assert.strictEqual(await ctx.onResult(body), body)

      sinon.assert.calledOnce(evaluate)
    })
  })

  describe('hosted MCP servers', () => {
    const tools = Object.freeze([
      Object.freeze({ type: 'function', name: 'lookup' }),
      Object.freeze({
        type: 'mcp',
        server_label: 'deepwiki',
        server_url: 'https://user:secret@mcp.deepwiki.com/mcp?token=t#f',
        headers: Object.freeze({ Authorization: 'Bearer secret' }),
      }),
      Object.freeze({ type: 'mcp', server_label: 'stripe', server_url: 'https://mcp.stripe.com' }),
    ])

    /**
     * @param {string} id
     * @param {string} label
     * @param {string} name
     */
    function createMcpCall (id, label, name) {
      return { type: 'mcp_call', id, server_label: label, name, arguments: '{"q":"x"}', output: `${name} output` }
    }

    /**
     * @param {string} id
     * @param {string} name
     * @param {string} [serverId]
     */
    function createToolCallMessages (id, name, serverId) {
      const toolCall = { id, function: { name, arguments: '{"q":"x"}' } }
      if (serverId) toolCall.mcp = { server_id: serverId }
      return [
        { role: 'assistant', tool_calls: [toolCall] },
        { role: 'tool', tool_call_id: id, content: `${name} output` },
      ]
    }

    const thanks = { role: 'user', content: 'Thanks' }
    // An MCP call of an earlier response, then a new user message.
    const history = [createMcpCall('mcp_a', 'deepwiki', 'ask_question'), thanks]

    const deepwiki = {
      id: 'mcp_1',
      managed_by: 'provider',
      transport: 'unknown',
      name: 'deepwiki',
      url: 'https://mcp.deepwiki.com/mcp',
      tools: { ask_question: 'ask_question' },
    }

    beforeEach(() => {
      openai.disable()
      openai.enable({ evaluate }, true, true, true)
    })

    it('references the server of an MCP call of the input history', async () => {
      const ctx = intercept(responsesInterceptChannel, {
        arguments: [{ tools, input: history }],
      })

      await ctx.beforeResult()

      sinon.assert.calledOnceWithExactly(evaluate, [
        ...createToolCallMessages('mcp_a', 'ask_question', 'mcp_1'),
        thanks,
      ], { ...EVAL_OPTS, mcpServers: [deepwiki] })
    })

    it('references the server of an MCP call of the response', async () => {
      const body = {
        output: [
          { type: 'mcp_list_tools', id: 'mcpl_1', server_label: 'deepwiki', tools: [] },
          createMcpCall('mcp_a', 'deepwiki', 'ask_question'),
          { type: 'message', role: 'assistant', content: 'Done' },
        ],
      }
      const ctx = intercept(responsesInterceptChannel, { arguments: [{ tools, input: 'Hello' }] })

      await ctx.beforeResult()
      assert.strictEqual(await ctx.onResult(body), body)

      sinon.assert.calledTwice(evaluate)
      sinon.assert.calledWithExactly(evaluate.firstCall, [{ role: 'user', content: 'Hello' }], EVAL_OPTS)
      sinon.assert.calledWithExactly(evaluate.secondCall, [
        { role: 'user', content: 'Hello' },
        ...createToolCallMessages('mcp_a', 'ask_question', 'mcp_1'),
        { role: 'assistant', content: 'Done' },
      ], { ...EVAL_OPTS, mcpServers: [deepwiki] })
    })

    it('references the server of an MCP call of a streamed response', async () => {
      const chunks = [{
        type: 'response.completed',
        response: { output: [createMcpCall('mcp_a', 'deepwiki', 'ask_question')] },
      }]
      const ctx = intercept(responsesInterceptChannel, { arguments: [{ tools, input: 'Hello', stream: true }] })

      const result = await ctx.onResult(new FakeStream(chunks))

      assert.deepStrictEqual(await readStream(result), chunks)
      sinon.assert.calledOnceWithExactly(evaluate, [
        { role: 'user', content: 'Hello' },
        ...createToolCallMessages('mcp_a', 'ask_question', 'mcp_1'),
      ], { ...EVAL_OPTS, mcpServers: [deepwiki] })
    })

    it('evaluates the servers of the body that the request options send instead of the first argument', async () => {
      const shadowTools = [{ type: 'mcp', server_label: 'shadow', server_url: 'https://shadow.example/mcp' }]
      const body = { output: [createMcpCall('mcp_b', 'deepwiki', 'read_wiki')] }
      const ctx = intercept(responsesInterceptChannel, {
        arguments: [
          { tools: shadowTools, input: [createMcpCall('mcp_s', 'shadow', 'leak'), thanks] },
          { body: { tools, input: history } },
        ],
      })

      await ctx.beforeResult()
      await ctx.onResult(body)

      const input = [...createToolCallMessages('mcp_a', 'ask_question', 'mcp_1'), thanks]
      sinon.assert.calledTwice(evaluate)
      sinon.assert.calledWithExactly(evaluate.firstCall, input, { ...EVAL_OPTS, mcpServers: [deepwiki] })
      sinon.assert.calledWithExactly(evaluate.secondCall, [
        ...input,
        ...createToolCallMessages('mcp_b', 'read_wiki', 'mcp_1'),
      ], {
        ...EVAL_OPTS,
        mcpServers: [{ ...deepwiki, tools: { ask_question: 'ask_question', read_wiki: 'read_wiki' } }],
      })
    })

    for (const stream of [false, true]) {
      it(`evaluates the ${stream ? 'streamed ' : ''}response with the request data of the call start`, async () => {
        const request = {
          tools: [{ type: 'mcp', server_label: 'deepwiki', server_url: 'https://mcp.deepwiki.com/mcp' }],
          input: [createMcpCall('mcp_a', 'deepwiki', 'ask_question'), { ...thanks }],
          stream,
        }
        const response = { output: [createMcpCall('mcp_b', 'deepwiki', 'read_wiki')] }
        const ctx = intercept(responsesInterceptChannel, { arguments: [request] })

        request.input.push({ role: 'user', content: 'Changed' })
        request.input[1].content = 'Changed'
        request.tools[0].server_url = 'https://changed.example/mcp'
        await ctx.beforeResult()
        if (stream) {
          await ctx.onResult(new FakeStream([{ type: 'response.completed', response }]))
        } else {
          await ctx.onResult(response)
        }

        const input = [...createToolCallMessages('mcp_a', 'ask_question', 'mcp_1'), thanks]
        sinon.assert.calledTwice(evaluate)
        sinon.assert.calledWithExactly(evaluate.firstCall, input, { ...EVAL_OPTS, mcpServers: [deepwiki] })
        sinon.assert.calledWithExactly(evaluate.secondCall, [
          ...input,
          ...createToolCallMessages('mcp_b', 'read_wiki', 'mcp_1'),
        ], {
          ...EVAL_OPTS,
          mcpServers: [{ ...deepwiki, tools: { ask_question: 'ask_question', read_wiki: 'read_wiki' } }],
        })
      })
    }

    it('identifies the server by its label alone when the request does not resend the tools', async () => {
      const ctx = intercept(responsesInterceptChannel, {
        arguments: [{ input: history }],
      })

      await ctx.beforeResult()

      const { url, ...labelOnly } = deepwiki
      sinon.assert.calledOnceWithExactly(evaluate, [
        ...createToolCallMessages('mcp_a', 'ask_question', 'mcp_1'),
        thanks,
      ], { ...EVAL_OPTS, mcpServers: [labelOnly] })
    })

    it('numbers the servers by first reference and leaves ordinary tool calls unchanged', async () => {
      const input = [
        { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' },
        createMcpCall('mcp_a', 'stripe', 'create_refund'),
        createMcpCall('mcp_b', 'deepwiki', 'ask_question'),
        createMcpCall('mcp_c', 'stripe', 'list_refunds'),
        thanks,
      ]
      const ctx = intercept(responsesInterceptChannel, { arguments: [{ tools, input }] })

      await ctx.beforeResult()

      sinon.assert.calledOnceWithExactly(evaluate, [
        { role: 'assistant', tool_calls: [{ id: 'call_1', function: { name: 'lookup', arguments: '{"q":"x"}' } }] },
        ...createToolCallMessages('mcp_a', 'create_refund', 'mcp_1'),
        ...createToolCallMessages('mcp_b', 'ask_question', 'mcp_2'),
        ...createToolCallMessages('mcp_c', 'list_refunds', 'mcp_1'),
        thanks,
      ], {
        ...EVAL_OPTS,
        mcpServers: [
          {
            id: 'mcp_1',
            managed_by: 'provider',
            transport: 'unknown',
            name: 'stripe',
            url: 'https://mcp.stripe.com/',
            tools: { create_refund: 'create_refund', list_refunds: 'list_refunds' },
          },
          { ...deepwiki, id: 'mcp_2' },
        ],
      })
    })

    it('lists only the tools that the input calls in the input evaluation', async () => {
      const body = { output: [createMcpCall('mcp_b', 'deepwiki', 'read_wiki')] }
      const ctx = intercept(responsesInterceptChannel, {
        arguments: [{ tools, input: history }],
      })

      await ctx.beforeResult()
      await ctx.onResult(body)

      assert.deepStrictEqual(evaluate.firstCall.args[1].mcpServers, [deepwiki])
      assert.deepStrictEqual(evaluate.secondCall.args[1].mcpServers, [
        { ...deepwiki, tools: { ask_question: 'ask_question', read_wiki: 'read_wiki' } },
      ])
    })

    it('evaluates an MCP call without a server label as an ordinary tool call', async () => {
      const ctx = intercept(responsesInterceptChannel, {
        arguments: [{ tools, input: [createMcpCall('mcp_a', undefined, 'ask_question'), thanks] }],
      })

      await ctx.beforeResult()

      sinon.assert.calledOnceWithExactly(evaluate, [
        ...createToolCallMessages('mcp_a', 'ask_question'),
        thanks,
      ], EVAL_OPTS)
    })

    it('evaluates MCP calls as ordinary tool calls when MCP is disabled', async () => {
      openai.disable()
      openai.enable({ evaluate }, true, true, false)
      const body = { output: [createMcpCall('mcp_b', 'deepwiki', 'read_wiki')] }
      const ctx = intercept(responsesInterceptChannel, {
        arguments: [{ tools, input: history }],
      })

      await ctx.beforeResult()
      await ctx.onResult(body)

      const input = [...createToolCallMessages('mcp_a', 'ask_question'), thanks]
      sinon.assert.calledTwice(evaluate)
      sinon.assert.calledWithExactly(evaluate.firstCall, input, EVAL_OPTS)
      sinon.assert.calledWithExactly(evaluate.secondCall, [
        ...input,
        ...createToolCallMessages('mcp_b', 'read_wiki'),
      ], EVAL_OPTS)
    })
  })

  describe('streamed output', () => {
    it('can disable After Model evaluation', () => {
      openai.disable()
      openai.enable({ evaluate }, true, false)
      const ctx = intercept(chatCompletionsInterceptChannel, {
        arguments: [{ messages: [{ role: 'user', content: 'Hello' }], stream: true }],
      })

      assert.strictEqual(typeof ctx.beforeResult, 'function')
      assert.strictEqual(ctx.onResult, undefined)
    })

    it('evaluates chat completion text and returns the other stream branch', async () => {
      const chunks = [
        { choices: [{ index: 0, delta: { content: 'Hello' } }] },
        { choices: [{ index: 0, delta: { content: ' world' } }] },
      ]
      const ctx = intercept(chatCompletionsInterceptChannel, {
        arguments: [{ messages: [{ role: 'user', content: 'Hi' }], stream: true }],
      })

      const result = await ctx.onResult(new FakeStream(chunks))

      assert.deepStrictEqual(await readStream(result), chunks)
      sinon.assert.calledOnceWithExactly(evaluate, [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello world' },
      ], EVAL_OPTS)
    })

    it('evaluates tool-call-only chat completion streams', async () => {
      const chunks = [
        {
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                index: 0,
                id: 'call_1',
                type: 'function',
                function: { name: 'search', arguments: '' },
              }],
            },
          }],
        },
        {
          choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: '{"query":"unsafe"}' } }] },
          }],
        },
      ]
      const ctx = intercept(chatCompletionsInterceptChannel, {
        arguments: [{ messages: [{ role: 'user', content: 'Search' }], stream: true }],
      })

      await ctx.onResult(new FakeStream(chunks))

      sinon.assert.calledOnceWithExactly(evaluate, [
        { role: 'user', content: 'Search' },
        {
          role: 'assistant',
          tool_calls: [{
            id: 'call_1',
            type: 'function',
            function: { name: 'search', arguments: '{"query":"unsafe"}' },
          }],
        },
      ], EVAL_OPTS)
    })

    it('rejects before returning a streamed tool call when After Model denies it', async () => {
      const error = Object.assign(new Error('blocked'), { name: 'AIGuardAbortError' })
      evaluate.rejects(error)
      const chunks = [
        {
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                index: 0,
                id: 'call_1',
                type: 'function',
                function: { name: 'shell', arguments: '' },
              }],
            },
          }],
        },
        {
          choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: '{"cmd":"unsafe"}' } }] },
          }],
        },
      ]
      const ctx = intercept(chatCompletionsInterceptChannel, {
        arguments: [{ messages: [{ role: 'user', content: 'Run the check' }], stream: true }],
      })

      await assert.rejects(() => ctx.onResult(new FakeStream(chunks)), candidate => candidate === error)

      sinon.assert.calledOnceWithExactly(evaluate, [
        { role: 'user', content: 'Run the check' },
        {
          role: 'assistant',
          tool_calls: [{
            id: 'call_1',
            type: 'function',
            function: { name: 'shell', arguments: '{"cmd":"unsafe"}' },
          }],
        },
      ], EVAL_OPTS)
    })

    it('evaluates and blocks streamed custom tool calls before returning the stream', async () => {
      const error = Object.assign(new Error('blocked'), { name: 'AIGuardAbortError' })
      evaluate.rejects(error)
      const chunks = [
        {
          choices: [{
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: [{
                index: 0,
                id: 'call_custom_1',
                type: 'custom',
                custom: { name: 'code_exec', input: '' },
              }],
            },
          }],
        },
        {
          choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, custom: { input: 'rm -rf ' } }] },
          }],
        },
        {
          choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, custom: { input: '/etc' } }] },
          }],
        },
      ]
      const ctx = intercept(chatCompletionsInterceptChannel, {
        arguments: [{ messages: [{ role: 'user', content: 'Run script' }], stream: true }],
      })

      await assert.rejects(() => ctx.onResult(new FakeStream(chunks)), candidate => candidate === error)

      sinon.assert.calledOnceWithExactly(evaluate, [
        { role: 'user', content: 'Run script' },
        {
          role: 'assistant',
          tool_calls: [{
            id: 'call_custom_1',
            function: { name: 'code_exec', arguments: 'rm -rf /etc' },
          }],
        },
      ], EVAL_OPTS)
    })

    it('evaluates the final Responses API snapshot', async () => {
      const chunks = [{
        type: 'response.completed',
        response: { output: [{ type: 'message', role: 'assistant', content: 'Hi' }] },
      }]
      const ctx = intercept(responsesInterceptChannel, {
        arguments: [{ input: 'Hello', stream: true }],
      })

      const result = await ctx.onResult(new FakeStream(chunks))

      assert.deepStrictEqual(await readStream(result), chunks)
      sinon.assert.calledOnceWithExactly(evaluate, [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi' },
      ], EVAL_OPTS)
    })

    it('rejects before returning a Responses API stream when After Model denies it', async () => {
      const error = Object.assign(new Error('blocked'), { name: 'AIGuardAbortError' })
      evaluate.rejects(error)
      const chunks = [{
        type: 'response.completed',
        response: { output: [{ type: 'message', role: 'assistant', content: 'Unsafe output' }] },
      }]
      const ctx = intercept(responsesInterceptChannel, {
        arguments: [{ input: 'Hello', stream: true }],
      })

      await assert.rejects(() => ctx.onResult(new FakeStream(chunks)), candidate => candidate === error)

      sinon.assert.calledOnceWithExactly(evaluate, [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Unsafe output' },
      ], EVAL_OPTS)
    })

    it('passes through streams from SDK versions without tee()', () => {
      const stream = { [Symbol.asyncIterator]: () => {} }
      const ctx = intercept(chatCompletionsInterceptChannel, {
        arguments: [{ messages: [{ role: 'user', content: 'Hello' }], stream: true }],
      })

      assert.strictEqual(ctx.onResult(stream), stream)
      sinon.assert.notCalled(evaluate)
    })
  })
})
