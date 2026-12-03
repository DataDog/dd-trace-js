'use strict'

const assert = require('node:assert/strict')

const { afterEach, beforeEach, describe, it } = require('mocha')
const { channel } = require('dc-polyfill')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../../setup/core')
const { createFrozenError } = require('../../../src/microvm-lifecycle')

const thawChannel = channel('datadog:microvm:thaw')

describe('LLMObs setAgentStrategy', () => {
  let setAgentStrategy
  let fetchAgentInfo
  let decisions
  let config

  beforeEach(() => {
    fetchAgentInfo = sinon.stub()
    decisions = []
    config = { url: new URL('http://localhost:8126'), llmobs: { DD_LLMOBS_AGENTLESS_ENABLED: undefined } }
    const load = proxyquire.noPreserveCache()
    ;({ setAgentStrategy } = load('../../../src/llmobs/writers/util', {
      '../../agent/info': { fetchAgentInfo },
    }))
  })

  afterEach(() => {
    // A failing test must not leave its thaw subscriber behind for the next one.
    thawChannel.publish()
  })

  function start () {
    setAgentStrategy(config, (agentless, agentAvailable) => decisions.push({ agentless, agentAvailable }))
  }

  it('selects the agent route when /info advertises the EVP proxy', () => {
    fetchAgentInfo.yields(null, { endpoints: ['/evp_proxy/v2/'] })
    start()

    assert.deepEqual(decisions, [{ agentless: false, agentAvailable: undefined }])
  })

  it('selects agentless when /info fails', () => {
    fetchAgentInfo.yields(new Error('ECONNREFUSED'))
    start()

    assert.deepEqual(decisions, [{ agentless: true, agentAvailable: false }])
  })

  it('makes no decision from a discovery cancelled by the MicroVM freeze, and asks again after the thaw', () => {
    fetchAgentInfo.onFirstCall().yields(createFrozenError())
    fetchAgentInfo.onSecondCall().yields(null, { endpoints: ['/evp_proxy/v2/'] })
    start()

    assert.deepEqual(decisions, [])
    assert.equal(fetchAgentInfo.callCount, 1)

    thawChannel.publish()

    assert.equal(fetchAgentInfo.callCount, 2)
    assert.deepEqual(decisions, [{ agentless: false, agentAvailable: undefined }])
  })

  it('asks only once per thaw', () => {
    fetchAgentInfo.onFirstCall().yields(createFrozenError())
    fetchAgentInfo.onSecondCall().yields(null, { endpoints: ['/evp_proxy/v2/'] })
    start()

    thawChannel.publish()
    thawChannel.publish()

    assert.equal(fetchAgentInfo.callCount, 2)
    assert.equal(decisions.length, 1)
  })

  it('does not discover when agentless is configured', () => {
    config.llmobs.DD_LLMOBS_AGENTLESS_ENABLED = true
    start()

    assert.deepEqual(decisions, [{ agentless: true, agentAvailable: undefined }])
    sinon.assert.notCalled(fetchAgentInfo)
  })
})
