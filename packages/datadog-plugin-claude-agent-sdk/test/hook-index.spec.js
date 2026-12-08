'use strict'

const assert = require('node:assert/strict')
const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

function createFakeDc () {
  const channels = new Map()
  const events = []

  function makeChannel (channelName, subscribers, point) {
    return {
      publish (ctx) {
        events.push({ channelName, point, ctx })
        for (const subscriber of subscribers) {
          subscriber[point]?.(ctx)
        }
      },
      get hasSubscribers () {
        return subscribers.some(subscriber => subscriber[point])
      },
    }
  }

  function tracingChannel (channelName) {
    let channel = channels.get(channelName)
    if (channel) return channel

    const subscribers = []
    channel = {
      subscribe (subscriber) {
        subscribers.push(subscriber)
      },
      unsubscribe (subscriber) {
        const idx = subscribers.indexOf(subscriber)
        if (idx !== -1) subscribers.splice(idx, 1)
      },
      traceSync (fn, ctx) {
        channel.start.publish(ctx)
        try {
          const result = fn()
          channel.end.publish(ctx)
          return result
        } catch (error) {
          ctx.error = error
          channel.error.publish(ctx)
          throw error
        }
      },
    }

    for (const point of ['start', 'end', 'asyncStart', 'asyncEnd', 'error']) {
      channel[point] = makeChannel(channelName, subscribers, point)
    }

    channels.set(channelName, channel)
    return channel
  }

  return { channels, events, tracingChannel }
}

function loadInstrumentation () {
  const fakeDc = createFakeDc()

  // The instrumentation subscribes to the query channel at module scope on
  // require, so loading it with a fake `dc-polyfill` is all the setup needed.
  proxyquire.noPreserveCache().load('../../datadog-instrumentations/src/claude-agent-sdk', {
    'dc-polyfill': fakeDc,
  })

  return fakeDc
}

function subscribeDownstream (channels) {
  const noop = () => {}
  channels.get('orchestrion:@anthropic-ai/claude-agent-sdk:query').subscribe({
    asyncEnd: noop,
    error: noop,
  })
  channels.get('apm:claude-agent-sdk:step').subscribe({ start: noop, end: noop })
  channels.get('apm:claude-agent-sdk:llm').subscribe({ start: noop, end: noop })
  channels.get('apm:claude-agent-sdk:tool').subscribe({ start: noop, end: noop, error: noop })
}

function loadActiveInstrumentation () {
  const fakeDc = loadInstrumentation()
  subscribeDownstream(fakeDc.channels)

  return fakeDc
}

async function runHooks (hooks, event, input, toolUseId) {
  const matchers = hooks[event] || []
  for (const matcher of matchers) {
    for (const hook of matcher.hooks) {
      await hook(input, toolUseId)
    }
  }
}

function makeStream (chunks) {
  return {
    [Symbol.asyncIterator] () {
      let idx = 0
      return {
        next () {
          if (idx >= chunks.length) return Promise.resolve({ done: true })

          return Promise.resolve({ done: false, value: chunks[idx++] })
        },
      }
    },
  }
}

function makeClosableStream (chunks) {
  return {
    [Symbol.asyncIterator] () {
      let idx = 0
      return {
        next () {
          if (idx >= chunks.length) return Promise.resolve({ done: true })

          return Promise.resolve({ done: false, value: chunks[idx++] })
        },
        return () {
          return Promise.resolve({ done: true })
        },
      }
    },
  }
}

function makeFailingStream (chunks, error) {
  return {
    [Symbol.asyncIterator] () {
      let idx = 0
      return {
        next () {
          if (idx < chunks.length) return Promise.resolve({ done: false, value: chunks[idx++] })

          return Promise.reject(error)
        },
      }
    },
  }
}

describe('claude-agent-sdk hook index instrumentation', () => {
  it('uses init metadata when another system message arrives first', async () => {
    const { channels } = loadActiveInstrumentation()
    const queryChannel = channels.get('orchestrion:@anthropic-ai/claude-agent-sdk:query')
    const ctx = {
      arguments: [{ prompt: 'hello' }],
      result: makeStream([
        { type: 'system', subtype: 'session_title_changed', session_id: 'title-session' },
        {
          type: 'system',
          subtype: 'init',
          session_id: 'init-session',
          cwd: '/project',
          permissionMode: 'default',
        },
        { type: 'result', result: 'done' },
      ]),
    }

    queryChannel.start.publish(ctx)
    queryChannel.end.publish(ctx)

    for await (const message of ctx.result) assert.ok(message.type)

    assert.equal(ctx.session_id, 'init-session')
    assert.equal(ctx.cwd, '/project')
    assert.equal(ctx.permissionMode, 'default')
    assert.equal(ctx.output, 'done')
  })

  describe('turns after a result', () => {
    let clock

    beforeEach(() => {
      clock = sinon.useFakeTimers({ now: 1000, toFake: ['Date'] })
    })

    afterEach(() => {
      clock.restore()
    })

    function text (id, value) {
      return {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id,
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: 'text', text: value }],
        },
      }
    }

    // chunk i is emitted at 1000 + 10 * (i + 1)
    async function trace (chunks) {
      const { channels, events } = loadActiveInstrumentation()
      const queryChannel = channels.get('orchestrion:@anthropic-ai/claude-agent-sdk:query')
      const ctx = {
        arguments: [{ prompt: 'delegate', options: {} }],
        result: {
          [Symbol.asyncIterator] () {
            let idx = 0
            return {
              next () {
                if (idx >= chunks.length) return Promise.resolve({ done: true })

                clock.tick(10)
                return Promise.resolve({ done: false, value: chunks[idx++] })
              },
            }
          },
        },
      }

      queryChannel.start.publish(ctx)
      queryChannel.end.publish(ctx)
      for await (const message of ctx.result) assert.ok(message.type)

      const starts = channel => events
        .filter(event => event.channelName === channel && event.point === 'start')
        .map(event => event.ctx)
      return { ctx, steps: starts('apm:claude-agent-sdk:step'), llms: starts('apm:claude-agent-sdk:llm') }
    }

    it('traces the turn the SDK runs after background tasks finish', async () => {
      const { ctx, steps, llms } = await trace([
        { type: 'system', subtype: 'init', session_id: 'stream-session' },
        text('main-1', 'started both subagents in the background'),
        { type: 'result', subtype: 'success', num_turns: 3, result: 'started both subagents in the background' },
        { type: 'system', subtype: 'init', session_id: 'stream-session' },
        { type: 'result', subtype: 'success', num_turns: 0, result: '' },
        { type: 'system', subtype: 'init', session_id: 'stream-session' },
        text('main-2', 'both subagents finished'),
        { type: 'result', subtype: 'success', num_turns: 1, result: 'both subagents finished' },
      ])

      assert.deepEqual(steps.map(step => [step.stepIndex, step.startTime, step.finishTime]), [
        [0, 1010, 1020],
        [1, 1060, 1070],
      ])
      assert.deepEqual(llms.map(llm => llm.llmStartIdx), [1, 6])
      assert.equal(ctx.output, 'both subagents finished')
    })

    it('does not start a step for trailing turns without an assistant message', async () => {
      const { steps, llms } = await trace([
        { type: 'system', subtype: 'init', session_id: 'stream-session' },
        text('main-1', 'done'),
        { type: 'system', subtype: 'session_state_changed', state: 'idle' },
        { type: 'result', subtype: 'success', num_turns: 1, result: 'done' },
        { type: 'system', subtype: 'init', session_id: 'stream-session' },
        { type: 'result', subtype: 'success', num_turns: 0, result: '' },
      ])

      assert.deepEqual(steps.map(step => step.stepIndex), [0])
      assert.deepEqual(llms.map(llm => llm.llmStartIdx), [1])
    })

    it('keeps late subagent messages out of main-agent turns', async () => {
      const launch = text('main-1', '')
      launch.message.content = [{
        type: 'tool_use', id: 'agent', name: 'Agent', input: { run_in_background: true },
      }]
      const child = text('child', '')
      child.parent_tool_use_id = 'agent'
      child.message.content = [{ type: 'tool_use', id: 'read', name: 'Read', input: { file_path: '/tmp/report' } }]
      const { steps, llms } = await trace([
        { type: 'system', subtype: 'init', session_id: 'stream-session' },
        launch,
        { type: 'system', subtype: 'task_started', tool_use_id: 'agent' },
        {
          type: 'user',
          parent_tool_use_id: null,
          message: { content: [{ type: 'tool_result', tool_use_id: 'agent', content: 'launched' }] },
        },
        text('main-2', 'started'),
        { type: 'result', subtype: 'success', result: 'started' },
        child,
        {
          type: 'user',
          parent_tool_use_id: 'agent',
          message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: 'report' }] },
        },
        { type: 'system', subtype: 'task_notification', tool_use_id: 'agent', status: 'completed' },
        text('main-3', 'summarized'),
        { type: 'result', subtype: 'success', result: 'summarized' },
      ])

      assert.deepEqual(steps.map(step => step.stepIndex), [0, 1, 2])
      assert.deepEqual(llms.map(llm => [llm.llmStartIdx, llm.parentToolUseId]), [[1, null], [4, null], [9, null]])
    })

    for (const withNotification of [true, false]) {
      const start = withNotification ? 'the task completion' : 'the first assistant message'

      it(`starts a follow-up turn at ${start}`, async () => {
        const chunks = [
          { type: 'system', subtype: 'init', session_id: 'stream-session' },
          text('main-1', 'started'),
          { type: 'result', subtype: 'success', result: 'started' },
          { type: 'system', subtype: 'task_progress', task_id: 'task' },
        ]
        if (withNotification) {
          chunks.push({ type: 'system', subtype: 'task_notification', task_id: 'task', status: 'completed' })
        }
        chunks.push(text('main-2', 'summarized'), { type: 'result', subtype: 'success', result: 'summarized' })

        const { steps, llms } = await trace(chunks)
        assert.deepEqual(steps.map(step => step.startTime), [1010, 1050])
        assert.deepEqual(llms.map(llm => llm.startTime), [1010, 1050])
      })
    }
  })

  it('does not add tracer hooks when no downstream subscribers exist', async () => {
    const { channels, events } = loadInstrumentation()
    const queryChannel = channels.get('orchestrion:@anthropic-ai/claude-agent-sdk:query')
    const queryArg = { prompt: 'hello', options: {} }
    const ctx = {
      arguments: [queryArg],
      result: makeStream([
        { type: 'system', subtype: 'init', session_id: 'stream-session' },
        { type: 'result', result: 'done' },
      ]),
    }

    queryChannel.start.publish(ctx)
    queryChannel.end.publish(ctx)

    for await (const message of ctx.result) {
      assert.ok(message.type)
    }

    assert.equal(ctx.arguments[0], queryArg)
    assert.equal(ctx.arguments[0].options.hooks, undefined)
    assert.equal(ctx.claudeAgentSdkTracing, undefined)
    assert.equal(ctx.streamResolved, undefined)
    assert.equal(events.some(event =>
      event.channelName === 'orchestrion:@anthropic-ai/claude-agent-sdk:query' &&
      event.point === 'asyncEnd'
    ), false)
  })

  it('merges SDK hooks and enriches spans from hook lifecycle data', async () => {
    const { channels, events } = loadActiveInstrumentation()
    const queryChannel = channels.get('orchestrion:@anthropic-ai/claude-agent-sdk:query')
    const userPromptSubmissions = []
    const customHook = () => ({})
    const ctx = {
      arguments: [{
        prompt: 'get weather',
        options: {
          model: 'claude-sonnet-4-6',
          systemPrompt: 'Be concise',
          resume: 'session-123',
          maxTurns: 3,
          permissionMode: 'acceptEdits',
          hooks: {
            UserPromptSubmit: [{
              hooks: [input => {
                userPromptSubmissions.push(input.prompt)
                return {}
              }],
            }],
            CustomEvent: [{ hooks: [customHook] }],
          },
        },
      }],
      result: makeStream([
        { type: 'system', subtype: 'init', session_id: 'stream-session' },
        {
          type: 'assistant',
          message: {
            id: 'msg-1',
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 10, output_tokens: 5 },
            content: [{
              type: 'tool_use',
              id: 'agent-tool',
              name: 'Agent',
              input: { description: 'Weather', prompt: 'ask the subagent' },
            }],
          },
        },
        {
          type: 'system',
          subtype: 'task_started',
          tool_use_id: 'agent-tool',
          session_id: 'stream-session',
        },
        {
          type: 'assistant',
          parent_tool_use_id: 'agent-tool',
          message: {
            id: 'sub-msg-1',
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 3, output_tokens: 4 },
            content: [{ type: 'text', text: 'subagent says hello' }],
          },
        },
        {
          type: 'user',
          message: {
            content: [{
              type: 'tool_result',
              tool_use_id: 'agent-tool',
              content: 'subagent result',
            }],
          },
        },
        {
          type: 'assistant',
          message: {
            id: 'msg-2',
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 10, output_tokens: 5 },
            content: [{
              type: 'tool_use',
              id: 'tool-success',
              name: 'mcp__local__fetch_weather',
              input: { location: 'CA' },
            }],
          },
        },
        {
          type: 'assistant',
          message: {
            id: 'msg-2',
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 10, output_tokens: 5 },
            content: [{
              type: 'tool_use',
              id: 'tool-failure',
              name: 'mcp__local__fetch_weather',
              input: { location: 'NY' },
            }],
          },
        },
        {
          type: 'user',
          message: {
            content: [{
              type: 'tool_result',
              tool_use_id: 'tool-success',
              content: 'CA is 72F',
            }, {
              type: 'tool_result',
              tool_use_id: 'sibling-tool',
              content: 'sibling result',
            }],
          },
        },
        {
          type: 'assistant',
          message: {
            id: 'msg-3',
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 2, output_tokens: 1 },
            content: [{ type: 'text', text: 'after failed tool' }],
          },
        },
        { type: 'result', result: 'done' },
      ]),
    }

    queryChannel.start.publish(ctx)

    const hooks = ctx.arguments[0].options.hooks
    assert.equal(hooks.CustomEvent[0].hooks[0], customHook)

    await runHooks(hooks, 'SessionStart', {
      session_id: 'hook-session',
      source: 'sdk',
      cwd: '/project',
      transcript_path: '/project/transcript.jsonl',
      agent_type: 'main',
      permission_mode: 'default',
    })
    await runHooks(hooks, 'UserPromptSubmit', { session_id: 'hook-session', prompt: 'get weather' })
    await runHooks(hooks, 'SubagentStart', {
      session_id: 'hook-session',
      agent_id: 'agent-1',
      agent_type: 'weather-fetcher',
    })
    await runHooks(hooks, 'SubagentStop', {
      session_id: 'hook-session',
      agent_id: 'agent-1',
      agent_type: 'weather-fetcher',
      agent_transcript_path: '/project/subagent.jsonl',
      last_assistant_message: 'NY is 72F',
    })
    await runHooks(hooks, 'PreToolUse', {
      session_id: 'hook-session',
      tool_use_id: 'tool-success',
      tool_name: 'mcp__local__fetch_weather',
      tool_input: { location: 'CA' },
    })
    await runHooks(hooks, 'PostToolUse', {
      session_id: 'hook-session',
      tool_use_id: 'tool-success',
      tool_input: { location: 'CA', units: 'fahrenheit' },
      tool_response: 'CA is 72F',
    })
    await runHooks(hooks, 'PreToolUse', {
      session_id: 'hook-session',
      tool_use_id: 'agent-tool',
      tool_name: 'Agent',
      tool_input: { description: 'Weather', prompt: 'ask the subagent' },
    })
    await runHooks(hooks, 'PostToolUse', {
      session_id: 'hook-session',
      tool_use_id: 'agent-tool',
      tool_response: 'subagent result',
    })
    await runHooks(hooks, 'PreToolUse', {
      session_id: 'hook-session',
      tool_use_id: 'tool-failure',
      tool_name: 'mcp__local__fetch_weather',
      tool_input: { location: 'NY' },
    })
    await runHooks(hooks, 'PostToolUseFailure', {
      session_id: 'hook-session',
      tool_use_id: 'tool-failure',
      error: 'permission denied',
      is_interrupt: true,
    })
    await runHooks(hooks, 'Stop', {
      stop_reason: 'complete',
      last_assistant_message: 'done',
    })
    await runHooks(hooks, 'SessionEnd', { reason: 'complete' })

    queryChannel.end.publish(ctx)

    for await (const message of ctx.result) {
      assert.ok(message.type)
    }

    assert.deepEqual(userPromptSubmissions, ['get weather'])
    assert.equal(ctx.streamResolved, true)
    assert.equal(ctx.session_id, 'hook-session')
    assert.equal(ctx.cwd, '/project')
    assert.equal(ctx.permissionMode, 'acceptEdits')
    assert.equal(ctx.output, 'done')
    assert.equal(typeof ctx.finishTime, 'number')

    const starts = events.filter(event => event.point === 'start')
    const stepStart = starts.find(event => event.channelName === 'apm:claude-agent-sdk:step')
    const llmStart = starts.find(event => event.channelName === 'apm:claude-agent-sdk:llm')
    const llmStarts = starts.filter(event => event.channelName === 'apm:claude-agent-sdk:llm')
    const toolStarts = starts.filter(event => event.channelName === 'apm:claude-agent-sdk:tool')

    assert.equal(stepStart.ctx.stepIndex, 0)
    assert.equal(llmStart.ctx.model, 'claude-sonnet-4-6')
    assert.equal(llmStarts.length, 4)
    for (const event of llmStarts) {
      assert.equal(event.ctx.systemPrompt, event.ctx.parentToolUseId ? undefined : 'Be concise')
    }
    assert.equal(toolStarts.length, 3)

    const agentTool = toolStarts.find(event => event.ctx.id === 'agent-tool').ctx
    assert.equal(agentTool.name, 'Agent')
    assert.deepEqual(agentTool.input, { description: 'Weather', prompt: 'ask the subagent' })

    const successTool = toolStarts.find(event => event.ctx.id === 'tool-success').ctx
    assert.equal(successTool.name, 'mcp__local__fetch_weather')
    assert.deepEqual(successTool.input, { location: 'CA', units: 'fahrenheit' })
    assert.deepEqual(successTool.output, [{
      type: 'tool_result',
      tool_use_id: 'tool-success',
      content: 'CA is 72F',
    }])

    const failedTool = toolStarts.find(event => event.ctx.id === 'tool-failure').ctx
    assert.equal(failedTool.name, 'mcp__local__fetch_weather')
    assert.equal(failedTool.error, 'permission denied')
    assert.equal(failedTool.isInterrupt, true)
    assert.ok(events.some(event =>
      event.channelName === 'apm:claude-agent-sdk:tool' &&
      event.point === 'error' &&
      event.ctx.id === 'tool-failure' &&
      event.ctx.error === 'permission denied'
    ))

    assert.ok(events.some(event =>
      event.channelName === 'orchestrion:@anthropic-ai/claude-agent-sdk:query' &&
      event.point === 'asyncEnd'
    ))
  })

  it('publishes query errors from the wrapped async iterator', async () => {
    const { channels, events } = loadActiveInstrumentation()
    const queryChannel = channels.get('orchestrion:@anthropic-ai/claude-agent-sdk:query')
    const error = new Error('stream failed')
    const ctx = {
      arguments: [{ prompt: 'hello' }],
      result: makeFailingStream([
        {
          type: 'system',
          subtype: 'init',
          session_id: 'stream-session',
        },
      ], error),
    }

    queryChannel.start.publish(ctx)
    queryChannel.end.publish(ctx)

    const iterator = ctx.result[Symbol.asyncIterator]()
    assert.deepEqual(await iterator.next(), {
      done: false,
      value: {
        type: 'system',
        subtype: 'init',
        session_id: 'stream-session',
      },
    })
    await assert.rejects(iterator.next(), error)

    assert.equal(ctx.error, error)
    assert.ok(events.some(event =>
      event.channelName === 'orchestrion:@anthropic-ai/claude-agent-sdk:query' &&
      event.point === 'error' &&
      event.ctx.error === error
    ))
    assert.ok(events.some(event =>
      event.channelName === 'orchestrion:@anthropic-ai/claude-agent-sdk:query' &&
      event.point === 'asyncEnd'
    ))
  })

  it('finalizes spans when the async iterator is closed early', async () => {
    const { channels, events } = loadActiveInstrumentation()
    const queryChannel = channels.get('orchestrion:@anthropic-ai/claude-agent-sdk:query')
    const ctx = {
      arguments: [{ prompt: 'hello' }],
      result: makeClosableStream([
        {
          type: 'system',
          subtype: 'init',
          session_id: 'stream-session',
        },
        {
          type: 'assistant',
          message: {
            id: 'msg-1',
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 1, output_tokens: 1 },
            content: [{ type: 'tool_use', id: 'read', name: 'Read', input: { file_path: '/tmp/report' } }],
          },
        },
        {
          type: 'assistant',
          message: {
            id: 'msg-2',
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 1, output_tokens: 1 },
            content: [{ type: 'text', text: 'unread response' }],
          },
        },
      ]),
    }

    queryChannel.start.publish(ctx)
    queryChannel.end.publish(ctx)

    const iterator = ctx.result[Symbol.asyncIterator]()
    assert.equal((await iterator.next()).done, false)
    assert.equal((await iterator.next()).done, false)
    await runHooks(ctx.arguments[0].options.hooks, 'PostToolUse', {
      session_id: 'stream-session',
      tool_name: 'Read',
      tool_response: 'read result',
    }, 'read')
    assert.deepEqual(await iterator.return(), { done: true })

    assert.equal(ctx.streamResolved, true)
    assert.equal(typeof ctx.finishTime, 'number')
    assert.ok(events.some(event =>
      event.channelName === 'orchestrion:@anthropic-ai/claude-agent-sdk:query' &&
      event.point === 'asyncEnd'
    ))
    assert.equal(events.filter(event =>
      event.channelName === 'apm:claude-agent-sdk:llm' &&
      event.point === 'start'
    ).length, 1)
    const toolEnd = events.find(event => event.channelName === 'apm:claude-agent-sdk:tool' && event.point === 'end')
    assert.equal(toolEnd?.ctx.output, 'read result')
  })
})
