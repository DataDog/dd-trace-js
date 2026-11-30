'use strict'

const { URL } = require('node:url')

const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

require('../../setup/core')

const load = proxyquire.noPreserveCache().noCallThru()

describe('AgentlessWriter while the MicroVM is frozen', () => {
  let createAgentlessExporter
  let exporter
  let lifecycle
  let writer

  beforeEach(() => {
    lifecycle = load('../../../src/microvm-lifecycle', {})
    exporter = {
      close: sinon.stub(),
      sendV04: sinon.stub().callsArg(1),
    }
    createAgentlessExporter = sinon.stub().returns(exporter)
    const encoder = {
      count: sinon.stub().returns(1),
      encode: sinon.stub(),
      makePayload: sinon.stub().returns(Buffer.from('v0.4 payload')),
      reset: sinon.stub(),
    }

    const AgentlessWriter = load('../../../src/exporters/agentless/writer', {
      '@datadog/libdatadog': { createAgentlessExporter },
      '../../config': () => ({ DD_API_KEY: 'test-api-key' }),
      '../../encode/0.4': { AgentEncoder: function () { return encoder } },
      '../../log': { debug: sinon.stub(), error: sinon.stub(), warn: sinon.stub() },
      '../../microvm-lifecycle': lifecycle,
      '../common/proxy': { getHttpsProxyAgent: sinon.stub().returns({}) },
    })
    writer = new AgentlessWriter({ url: new URL('https://intake.example') })
  })

  afterEach(() => {
    sinon.restore()
  })

  function flush () {
    return new Promise(resolve => writer.flush(resolve))
  }

  it('creates no exporter and completes the flush while frozen', async () => {
    lifecycle.freeze()

    await flush()

    sinon.assert.notCalled(createAgentlessExporter)
    sinon.assert.notCalled(exporter.sendV04)
  })

  it('closes the open exporter when the freeze is published', async () => {
    await flush()
    sinon.assert.calledOnce(exporter.sendV04)
    sinon.assert.notCalled(exporter.close)

    lifecycle.freeze()

    sinon.assert.calledOnce(exporter.close)
  })

  it('sends again after the thaw', async () => {
    await flush()
    lifecycle.freeze()
    await flush()
    sinon.assert.calledOnce(exporter.sendV04)

    lifecycle.thaw()
    await flush()

    sinon.assert.calledTwice(createAgentlessExporter)
    sinon.assert.calledTwice(exporter.sendV04)
  })
})
