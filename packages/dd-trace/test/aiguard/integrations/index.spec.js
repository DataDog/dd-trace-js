'use strict'

const assert = require('node:assert/strict')

const { channel } = require('dc-polyfill')
const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

const chatCompletionsInterceptChannel = channel('dd-trace:openai:chat.completions:intercept')

describe('AIGuard integration wiring', () => {
  const config = {
    aiguard: {
      DD_AI_GUARD_ANALYZE_STREAM_RESPONSES_ENABLED: true,
      DD_AI_GUARD_BLOCK: true,
      DD_AI_GUARD_MCP_ENABLED: true,
    },
  }
  let AIGuard
  let evaluate
  let aiguard

  beforeEach(() => {
    evaluate = sinon.stub().resolves()
    AIGuard = sinon.stub().returns({ evaluate })

    aiguard = proxyquire('../../../src/aiguard/index', {
      '../log': { error: sinon.stub() },
      './sdk': AIGuard,
    })
  })

  afterEach(() => {
    aiguard.disable()
    sinon.restore()
  })

  function publishChatIntercept () {
    const ctx = { arguments: [{ messages: [{ role: 'user', content: 'Hello' }] }], stream: false }
    chatCompletionsInterceptChannel.publish(ctx)
    return { ctx, intercepted: typeof ctx.beforeResult === 'function' }
  }

  it('subscribes, unsubscribes, and resubscribes AI Guard integrations', async () => {
    aiguard.enable({}, config)

    const enabled = publishChatIntercept()
    assert.strictEqual(enabled.intercepted, true)
    await enabled.ctx.beforeResult()
    sinon.assert.calledOnce(evaluate)

    aiguard.disable()

    assert.strictEqual(publishChatIntercept().intercepted, false)

    aiguard.enable({}, config)

    const reenabled = publishChatIntercept()
    assert.strictEqual(reenabled.intercepted, true)
    await reenabled.ctx.beforeResult()
    sinon.assert.calledTwice(AIGuard)
    sinon.assert.calledTwice(evaluate)
  })

  for (const disabled of [
    [],
    ['anthropic'],
    ['openai'],
    ['ai'],
    ['anthropic', 'openai'],
    ['anthropic', 'openai', 'ai'],
    ['openai', 'openai', 'unknown'],
    ['unknown', 'OpenAI'],
  ]) {
    it(`only subscribes enabled integrations with disabled list ${JSON.stringify(disabled)}`, async () => {
      aiguard.enable({}, {
        aiguard: { ...config.aiguard, DD_AI_GUARD_DISABLED_INTEGRATIONS: disabled },
      })

      const cases = [
        ['anthropic', 'dd-trace:anthropic:messages:intercept', { messages: [{ role: 'user', content: 'Hello' }] }],
        ['openai', 'dd-trace:openai:chat.completions:intercept', { messages: [{ role: 'user', content: 'Hello' }] }],
        ['openai', 'dd-trace:openai:responses:intercept', { input: 'Hello' }],
        ['ai', 'dd-trace:vercel-ai:model:intercept', {
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
        }],
      ]

      let evaluations = 0
      for (const [name, channelName, options] of cases) {
        const interceptChannel = channel(channelName)
        const ctx = { arguments: [options], method: 'doGenerate' }
        interceptChannel.publish(ctx)
        if (disabled.includes(name)) {
          assert.strictEqual(interceptChannel.hasSubscribers, false)
          assert.strictEqual(ctx.beforeResult, undefined)
          assert.strictEqual(ctx.onResult, undefined)
        } else {
          assert.strictEqual(typeof ctx.onResult, 'function')
          await ctx.beforeResult()
          evaluations++
          assert.strictEqual(evaluate.lastCall.args[1].integration, name)
        }
      }
      sinon.assert.callCount(evaluate, evaluations)
      assert.strictEqual(channel('dd-trace:anthropic:messages:prepare').hasSubscribers, !disabled.includes('anthropic'))

      aiguard.disable()
      for (const [, channelName] of cases) {
        assert.strictEqual(channel(channelName).hasSubscribers, false)
      }
      assert.strictEqual(channel('dd-trace:anthropic:messages:prepare').hasSubscribers, false)
    })
  }

  for (const mcpEnabled of [true, false]) {
    it(`identifies the hosted MCP servers of OpenAI calls when DD_AI_GUARD_MCP_ENABLED is ${mcpEnabled}`, async () => {
      aiguard.enable({}, { aiguard: { ...config.aiguard, DD_AI_GUARD_MCP_ENABLED: mcpEnabled } })

      const ctx = {
        arguments: [{
          input: [
            { type: 'mcp_call', id: 'mcp_a', server_label: 'deepwiki', name: 'ask_question', arguments: '{}' },
            { role: 'user', content: 'Thanks' },
          ],
        }],
      }
      channel('dd-trace:openai:responses:intercept').publish(ctx)
      await ctx.beforeResult()

      const [messages, opts] = evaluate.lastCall.args
      assert.strictEqual(Object.hasOwn(messages[0].tool_calls[0], 'mcp'), mcpEnabled)
      assert.strictEqual(Object.hasOwn(opts, 'mcpServers'), mcpEnabled)
    })
  }

  it('applies a new disabled list after disabling and re-enabling AI Guard', async () => {
    aiguard.enable({}, {
      aiguard: { ...config.aiguard, DD_AI_GUARD_DISABLED_INTEGRATIONS: ['openai'] },
    })
    assert.strictEqual(publishChatIntercept().intercepted, false)

    aiguard.disable()
    aiguard.enable({}, config)
    await publishChatIntercept().ctx.beforeResult()
    sinon.assert.calledOnce(evaluate)

    aiguard.disable()
    aiguard.enable({}, {
      aiguard: { ...config.aiguard, DD_AI_GUARD_DISABLED_INTEGRATIONS: ['openai'] },
    })
    assert.strictEqual(publishChatIntercept().intercepted, false)
    sinon.assert.calledOnce(evaluate)
  })

  function stubIntegrations () {
    const stubs = {
      anthropic: { enable: sinon.stub(), disable: sinon.stub() },
      mcp: { enable: sinon.stub(), disable: sinon.stub() },
      openai: { enable: sinon.stub(), disable: sinon.stub() },
      vercelAi: { enable: sinon.stub(), disable: sinon.stub() },
    }
    const integrations = proxyquire('../../../src/aiguard/integrations', {
      './anthropic': stubs.anthropic,
      './mcp': stubs.mcp,
      './openai': stubs.openai,
      './vercel-ai': stubs.vercelAi,
    })
    return { integrations, ...stubs }
  }

  it('enables and disables providers through the integrations index', () => {
    const { integrations, anthropic, mcp, openai, vercelAi } = stubIntegrations()
    const aiguard = { evaluate }

    integrations.enable(aiguard, true, true, [], true)
    integrations.disable()

    sinon.assert.calledOnceWithExactly(anthropic.enable, aiguard, true, true)
    sinon.assert.calledOnceWithExactly(openai.enable, aiguard, true, true, true)
    sinon.assert.calledOnceWithExactly(vercelAi.enable, aiguard, true, true)
    sinon.assert.calledOnceWithExactly(mcp.enable, aiguard, true)
    sinon.assert.calledOnce(anthropic.disable)
    sinon.assert.calledOnce(openai.disable)
    sinon.assert.calledOnce(vercelAi.disable)
    sinon.assert.calledOnce(mcp.disable)
    sinon.assert.callOrder(
      anthropic.enable,
      openai.enable,
      vercelAi.enable,
      mcp.enable,
      mcp.disable,
      vercelAi.disable,
      openai.disable,
      anthropic.disable,
    )
  })

  it('passes the block setting to the MCP checks', () => {
    const { integrations, mcp } = stubIntegrations()
    const aiguard = { evaluate }

    integrations.enable(aiguard, false, true, [], true)

    sinon.assert.calledOnceWithExactly(mcp.enable, aiguard, false)
  })

  it('does not enable the MCP checks when the MCP kill switch is off', () => {
    const { integrations, mcp, openai } = stubIntegrations()
    const aiguard = { evaluate }

    integrations.enable(aiguard, true, true, [], false)

    sinon.assert.notCalled(mcp.enable)
    sinon.assert.calledOnceWithExactly(openai.enable, aiguard, true, true, false)
  })

  it('does not enable the MCP checks when mcp is a disabled integration', () => {
    const { integrations, anthropic, mcp, openai, vercelAi } = stubIntegrations()
    const aiguard = { evaluate }

    integrations.enable(aiguard, true, true, ['mcp'], true)

    sinon.assert.notCalled(mcp.enable)
    sinon.assert.calledOnceWithExactly(openai.enable, aiguard, true, true, true)
    sinon.assert.calledOnceWithExactly(anthropic.enable, aiguard, true, true)
    sinon.assert.calledOnceWithExactly(vercelAi.enable, aiguard, true, true)
  })

  it('enables the MCP checks when only openai is a disabled integration', () => {
    const { integrations, mcp, openai } = stubIntegrations()
    const aiguard = { evaluate }

    integrations.enable(aiguard, true, true, ['openai'], true)

    sinon.assert.notCalled(openai.enable)
    sinon.assert.calledOnceWithExactly(mcp.enable, aiguard, true)
  })

  for (const value of [true, false]) {
    it(`passes the MCP kill switch ${value} to the integrations`, () => {
      const integrations = { enable: sinon.stub(), disable: sinon.stub() }
      const wiring = proxyquire('../../../src/aiguard/index', {
        '../log': { error: sinon.stub() },
        './integrations': integrations,
        './sdk': AIGuard,
      })

      wiring.enable({}, { aiguard: { ...config.aiguard, DD_AI_GUARD_MCP_ENABLED: value } })
      wiring.disable()

      sinon.assert.calledOnceWithExactly(integrations.enable, sinon.match.object, true, true, undefined, value)
    })
  }

  it('passes the disabled integrations and the MCP kill switch to the integrations', () => {
    const integrations = { enable: sinon.stub(), disable: sinon.stub() }
    const wiring = proxyquire('../../../src/aiguard/index', {
      '../log': { error: sinon.stub() },
      './integrations': integrations,
      './sdk': AIGuard,
    })

    wiring.enable({}, { aiguard: { ...config.aiguard, DD_AI_GUARD_DISABLED_INTEGRATIONS: ['mcp'] } })
    wiring.disable()

    sinon.assert.calledOnceWithExactly(integrations.enable, sinon.match.object, true, true, ['mcp'], true)
  })

  describe('MCP channel subscription', () => {
    const callToolInterceptChannel = channel('dd-trace:mcp:callTool:intercept')
    const listToolsResultChannel = channel('dd-trace:mcp:listTools:result')

    it('subscribes to no MCP channel when the MCP kill switch is off', () => {
      aiguard.enable({}, { aiguard: { ...config.aiguard, DD_AI_GUARD_MCP_ENABLED: false } })

      assert.strictEqual(callToolInterceptChannel.hasSubscribers, false)
      assert.strictEqual(listToolsResultChannel.hasSubscribers, false)
      assert.strictEqual(publishChatIntercept().intercepted, true)
    })

    it('subscribes to no MCP channel when mcp is a disabled integration', () => {
      aiguard.enable({}, { aiguard: { ...config.aiguard, DD_AI_GUARD_DISABLED_INTEGRATIONS: ['mcp'] } })

      assert.strictEqual(callToolInterceptChannel.hasSubscribers, false)
      assert.strictEqual(listToolsResultChannel.hasSubscribers, false)
      assert.strictEqual(publishChatIntercept().intercepted, true)
    })

    it('subscribes to the MCP channels when it is on', () => {
      aiguard.enable({}, { aiguard: { ...config.aiguard, DD_AI_GUARD_MCP_ENABLED: true } })

      assert.strictEqual(callToolInterceptChannel.hasSubscribers, true)
      assert.strictEqual(listToolsResultChannel.hasSubscribers, true)

      aiguard.disable()

      assert.strictEqual(callToolInterceptChannel.hasSubscribers, false)
      assert.strictEqual(listToolsResultChannel.hasSubscribers, false)
    })
  })
})
