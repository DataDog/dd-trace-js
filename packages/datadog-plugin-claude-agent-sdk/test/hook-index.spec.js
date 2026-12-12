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
            content: [{ type: 'text', text: 'partial response' }],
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
  })

  describe('parallel subagents', () => {
    let clock

    beforeEach(() => {
      clock = sinon.useFakeTimers({ now: 1000, toFake: ['Date'] })
    })

    afterEach(() => {
      clock.restore()
    })

    // chunk i is emitted at 1000 + 10 * (i + 1)
    function makeTimedStream (chunks) {
      return {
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
      }
    }

    function assistant (id, content, parentToolUseId = null) {
      return {
        type: 'assistant',
        parent_tool_use_id: parentToolUseId,
        message: { id, model: 'claude-sonnet-4-6', usage: { input_tokens: 1, output_tokens: 1 }, content: [content] },
      }
    }

    function agentCall (messageId, toolUseId, prompt) {
      return assistant(messageId, { type: 'tool_use', id: toolUseId, name: 'Agent', input: { prompt } })
    }

    function taskStarted (toolUseId, isBackgrounded) {
      return {
        type: 'system',
        subtype: 'task_started',
        task_id: `task-${toolUseId}`,
        tool_use_id: toolUseId,
        is_backgrounded: isBackgrounded,
      }
    }

    function taskNotification (toolUseId, status = 'completed') {
      return {
        type: 'system',
        subtype: 'task_notification',
        task_id: `task-${toolUseId}`,
        tool_use_id: toolUseId,
        status,
        summary: `Task ${status}`,
      }
    }

    function toolResult (toolUseId, content) {
      return {
        type: 'user',
        parent_tool_use_id: null,
        message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] },
      }
    }

    function subagentPrompt (toolUseId, text) {
      return { type: 'user', parent_tool_use_id: toolUseId, message: { content: [{ type: 'text', text }] } }
    }

    async function trace (chunks, hooks) {
      const { channels, events } = loadActiveInstrumentation()
      const queryChannel = channels.get('orchestrion:@anthropic-ai/claude-agent-sdk:query')
      const ctx = { arguments: [{ prompt: 'delegate', options: {} }], result: makeTimedStream(chunks) }

      queryChannel.start.publish(ctx)
      await hooks?.(ctx.arguments[0].options.hooks)
      queryChannel.end.publish(ctx)
      for await (const message of ctx.result) assert.ok(message.type)

      const indexOf = (channel, point, match) =>
        events.findIndex(event => event.channelName === channel && event.point === point && match(event.ctx))
      const toolStarts = events
        .filter(event => event.channelName === 'apm:claude-agent-sdk:tool' && event.point === 'start')
        .map(event => event.ctx)
      const llmParents = events
        .filter(event => event.channelName === 'apm:claude-agent-sdk:llm' && event.point === 'start')
        .map(event => event.ctx.parentToolUseId)

      // every llm span of a subagent is published while its Agent tool span is open
      for (const { id, name } of toolStarts) {
        if (name !== 'Agent') continue
        const toolStart = indexOf('apm:claude-agent-sdk:tool', 'start', toolCtx => toolCtx.id === id)
        const toolEnd = indexOf('apm:claude-agent-sdk:tool', 'end', toolCtx => toolCtx.id === id)
        const llmStart = indexOf('apm:claude-agent-sdk:llm', 'start', llmCtx => llmCtx.parentToolUseId === id)
        assert.ok(toolStart < llmStart && llmStart < toolEnd, `llm span of ${id} is nested in its tool span`)
      }

      const toolErrors = events
        .filter(event => event.channelName === 'apm:claude-agent-sdk:tool' && event.point === 'error')
        .map(event => [event.ctx.id, event.ctx.error?.message])

      return { toolStarts, llmParents, toolErrors }
    }

    it('traces every subagent when task chunks arrive between the parallel Agent calls', async () => {
      const { toolStarts, llmParents } = await trace([
        { type: 'system', subtype: 'init', session_id: 'stream-session' },
        agentCall('main-1', 'agent-a', 'Reply ALPHA'),
        taskStarted('agent-a'),
        subagentPrompt('agent-a', 'Reply ALPHA'),
        agentCall('main-1', 'agent-b', 'Reply BETA'),
        taskStarted('agent-b', false),
        subagentPrompt('agent-b', 'Reply BETA'),
        assistant('sub-a-1', { type: 'text', text: 'ALPHA' }, 'agent-a'),
        taskNotification('agent-a'),
        toolResult('agent-a', 'ALPHA'),
        assistant('sub-b-1', { type: 'text', text: 'BETA' }, 'agent-b'),
        taskNotification('agent-b'),
        toolResult('agent-b', 'BETA'),
        assistant('main-2', { type: 'text', text: 'DONE' }),
        { type: 'result', result: 'DONE' },
      ])

      assert.deepEqual(toolStarts.map(tool => tool.id), ['agent-a', 'agent-b'])
      assert.deepEqual(llmParents, [null, 'agent-a', 'agent-b', null])
      assert.deepEqual(toolStarts.map(tool => [tool.startTime, tool.finishTime]), [[1030, 1100], [1060, 1130]])
    })

    it('nests background subagents under their Agent tool span until their task_notification', async () => {
      const { toolStarts, llmParents } = await trace([
        { type: 'system', subtype: 'init', session_id: 'stream-session' },
        agentCall('main-1', 'agent-a', 'Reply ALPHA'),
        taskStarted('agent-a', true),
        toolResult('agent-a', 'Async agent launched successfully.'),
        agentCall('main-1', 'agent-b', 'Reply BETA'),
        taskStarted('agent-b', true),
        toolResult('agent-b', 'Async agent launched successfully.'),
        assistant('sub-a-1', { type: 'text', text: 'ALPHA' }, 'agent-a'),
        taskNotification('agent-a'),
        assistant('sub-b-1', { type: 'text', text: 'BETA' }, 'agent-b'),
        taskNotification('agent-b'),
        assistant('main-2', { type: 'text', text: 'DONE' }),
        { type: 'result', result: 'DONE' },
      ], async hooks => {
        // PostToolUse fires at launch, long before a background subagent finishes
        await runHooks(hooks, 'PostToolUse', { tool_use_id: 'agent-a', tool_response: 'launched' })
      })

      assert.deepEqual(toolStarts.map(tool => tool.id), ['agent-a', 'agent-b'])
      assert.deepEqual(llmParents, [null, 'agent-a', 'agent-b', null])
      assert.deepEqual(toolStarts.map(tool => [tool.startTime, tool.finishTime]), [[1030, 1090], [1060, 1110]])
      assert.deepEqual(toolStarts[0].output, [{
        type: 'tool_result',
        tool_use_id: 'agent-a',
        content: 'Async agent launched successfully.',
      }])
    })

    it('nests a subagent moved to the background after it started', async () => {
      const { toolStarts, llmParents } = await trace([
        { type: 'system', subtype: 'init', session_id: 'stream-session' },
        agentCall('main-1', 'agent-a', 'Reply ALPHA'),
        taskStarted('agent-a', false),
        { type: 'system', subtype: 'task_updated', task_id: 'task-agent-a', patch: { is_backgrounded: true } },
        toolResult('agent-a', 'Async agent launched successfully.'),
        assistant('main-2', { type: 'text', text: 'waiting' }),
        assistant('sub-a-1', { type: 'text', text: 'ALPHA' }, 'agent-a'),
        taskNotification('agent-a'),
        { type: 'result', result: 'waiting' },
      ])

      assert.deepEqual(toolStarts.map(tool => tool.id), ['agent-a'])
      assert.deepEqual(llmParents, [null, 'agent-a', null])
      assert.deepEqual(toolStarts.map(tool => [tool.startTime, tool.finishTime]), [[1030, 1080]])
    })

    it('correlates legacy background completion by task id after the launch result', async () => {
      const { toolStarts, llmParents } = await trace([
        { type: 'system', subtype: 'init', session_id: 'stream-session' },
        agentCall('main-1', 'agent-a', 'Reply ALPHA'),
        taskStarted('agent-a'),
        toolResult('agent-a', 'Async agent launched successfully.'),
        assistant('sub-a-1', { type: 'text', text: 'ALPHA' }, 'agent-a'),
        assistant('main-2', { type: 'text', text: 'waiting' }),
        { type: 'result', result: 'waiting' },
        { ...taskNotification('agent-a'), tool_use_id: undefined },
      ])

      assert.deepEqual(llmParents, [null, 'agent-a', null])
      assert.deepEqual(toolStarts.map(tool => [tool.startTime, tool.finishTime]), [[1030, 1080]])
    })

    it('traces the next main-agent turn after a background completion', async () => {
      const { toolStarts, llmParents } = await trace([
        { type: 'system', subtype: 'init', session_id: 'stream-session' },
        agentCall('main-1', 'agent-a', 'Reply ALPHA'),
        taskStarted('agent-a', true),
        toolResult('agent-a', 'Async agent launched successfully.'),
        assistant('sub-a-1', { type: 'text', text: 'ALPHA' }, 'agent-a'),
        assistant('main-2', { type: 'text', text: 'waiting' }),
        { type: 'result', result: 'waiting' },
        taskNotification('agent-a'),
        assistant('main-3', { type: 'text', text: 'Agent finished' }),
        { type: 'result', result: 'Agent finished' },
      ])

      assert.deepEqual(llmParents, [null, 'agent-a', null, null])
      assert.equal(toolStarts[0].finishTime, 1080)
    })

    for (const status of ['failed', 'stopped']) {
      it(`reports a background task that ${status}`, async () => {
        const { toolStarts, toolErrors } = await trace([
          { type: 'system', subtype: 'init', session_id: 'stream-session' },
          agentCall('main-1', 'agent-a', 'Reply ALPHA'),
          taskStarted('agent-a', true),
          toolResult('agent-a', 'Async agent launched successfully.'),
          assistant('sub-a-1', { type: 'text', text: 'working' }, 'agent-a'),
          taskNotification('agent-a', status),
          { type: 'result', result: 'waiting' },
        ])

        assert.equal(toolStarts[0].finishTime, 1060)
        assert.deepEqual(toolErrors, status === 'failed' ? [['agent-a', 'Task failed']] : [])
      })
    }

    it('attributes a failure only to the background task that reported it', async () => {
      const { toolStarts, toolErrors } = await trace([
        { type: 'system', subtype: 'init', session_id: 'stream-session' },
        agentCall('main-1', 'agent-a', 'Reply ALPHA'),
        taskStarted('agent-a', true),
        toolResult('agent-a', 'Async agent launched successfully.'),
        agentCall('main-1', 'agent-b', 'Reply BETA'),
        taskStarted('agent-b', true),
        toolResult('agent-b', 'Async agent launched successfully.'),
        assistant('sub-a-1', { type: 'text', text: 'working' }, 'agent-a'),
        assistant('sub-b-1', { type: 'text', text: 'working' }, 'agent-b'),
        { type: 'result', result: 'waiting' },
        taskNotification('agent-b', 'failed'),
      ])

      assert.equal(toolStarts[0].error, undefined)
      assert.deepEqual(toolErrors, [['agent-b', 'Task failed']])
    })

    it('ends ordinary tools at their result and background Bash tasks at their notification', async () => {
      const { toolStarts } = await trace([
        { type: 'system', subtype: 'init', session_id: 'stream-session' },
        assistant('main-1', { type: 'tool_use', id: 'read', name: 'Read', input: {} }),
        { type: 'tool_progress', tool_use_id: 'read', parent_tool_use_id: null },
        { type: 'user', parent_tool_use_id: null, message: { content: 'Keep going.' } },
        toolResult('read', 'file contents'),
        assistant('main-2', { type: 'tool_use', id: 'bash', name: 'Bash', input: {} }),
        taskStarted('bash', true),
        toolResult('bash', 'launched'),
        taskNotification('bash'),
        { type: 'result', result: 'waiting' },
      ])

      assert.deepEqual(toolStarts.map(tool => [tool.id, tool.finishTime]), [['read', 1050], ['bash', 1090]])
    })
  })
})
