'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

require('../../setup/core')

const load = proxyquire.noPreserveCache()

const { createFrozenError } = require('../../../src/microvm-lifecycle')

describe('AgentWriter when a send is cancelled by the MicroVM freeze', () => {
  let log
  let request
  let runtimeMetrics
  let startupLog
  let writer

  beforeEach(() => {
    request = sinon.stub()
    log = { debug: sinon.spy(), error: sinon.spy(), errorWithoutTelemetry: sinon.spy() }
    runtimeMetrics = { increment: sinon.spy() }
    startupLog = { logIntegrations: sinon.spy(), logAgentError: sinon.spy() }
    const encoder = {
      encode: sinon.stub(),
      count: sinon.stub().returns(1),
      makePayload: sinon.stub().returns([]),
    }

    const Writer = load('../../../src/exporters/agent/writer', {
      '../common/request': request,
      '../../encode/0.4': { AgentEncoder: sinon.stub().returns(encoder) },
      '../../log': log,
      '../../runtime_metrics': runtimeMetrics,
      '../../startup-log': startupLog,
    })
    writer = new Writer({
      url: new URL('http://127.0.0.1:8126'),
      prioritySampler: { update: sinon.spy() },
      protocolVersion: '0.4',
    })
  })

  /**
   * @returns {string[]}
   */
  function errorMetrics () {
    return runtimeMetrics.increment.args
      .map(([name]) => name)
      .filter(name => name.includes('.errors'))
  }

  it('completes the flush without counting or logging an error', async () => {
    request.yields(createFrozenError())

    await new Promise(resolve => writer.flush(resolve))

    sinon.assert.calledOnce(request)
    assert.deepStrictEqual(errorMetrics(), [])
    sinon.assert.notCalled(log.errorWithoutTelemetry)
    sinon.assert.notCalled(startupLog.logAgentError)
  })

  it('counts and logs any other request error', async () => {
    request.yields(new Error('agent unreachable'))

    await new Promise(resolve => writer.flush(resolve))

    assert.ok(errorMetrics().length > 0)
    sinon.assert.calledOnce(log.errorWithoutTelemetry)
    sinon.assert.calledOnce(startupLog.logAgentError)
  })
})
