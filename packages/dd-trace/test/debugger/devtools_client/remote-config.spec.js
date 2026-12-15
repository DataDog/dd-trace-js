'use strict'

const assert = require('node:assert/strict')

const { beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../../setup/mocha')

describe('remote config failure reasons', () => {
  let probePort, onMessage, ackError, addBreakpoint, removeBreakpoint, modifyBreakpoint

  beforeEach(() => {
    probePort = { on: sinon.spy(), postMessage: sinon.spy() }
    ackError = sinon.spy()
    addBreakpoint = sinon.stub().resolves()
    removeBreakpoint = sinon.stub().resolves()
    modifyBreakpoint = sinon.stub().resolves()
    proxyquire('../../../src/debugger/devtools_client/remote_config', {
      'node:worker_threads': { workerData: { probePort }, '@noCallThru': true },
      './breakpoints': {
        addBreakpoint,
        removeBreakpoint,
        modifyBreakpoint,
        '@noCallThru': true,
      },
      './status': {
        ackReceived: sinon.spy(), ackInstalled: sinon.spy(), ackError, '@noCallThru': true,
      },
      './log': { debug: sinon.spy(), error: sinon.spy(), '@noCallThru': true },
    })
    const messageSubscription = probePort.on.getCalls().find(call => call.args[0] === 'message')
    assert.ok(messageSubscription)
    onMessage = messageSubscription.args[1]
  })

  for (const { overrides, action = 'apply', reason, message, title } of [
    {
      overrides: { type: 'CUSTOMER_PROBE' },
      reason: 'unsupported_probe_type',
      message: 'Unsupported probe type:',
    },
    {
      overrides: { where: { typeName: 'customer-file.js', methodName: 'customerMethod' } },
      reason: 'unsupported_insertion_point',
      message: 'Unsupported probe insertion point!',
    },
    {
      overrides: { captureSnapshot: true, captureExpressions: [{}] },
      reason: 'conflicting_capture_options',
      message: 'Cannot set both captureSnapshot and captureExpressions',
    },
    {
      overrides: {},
      action: 'customer-action',
      reason: 'unknown_remote_config_action',
      message: 'Cannot process probe',
    },
    {
      overrides: { budget: { limit: 0, unit: 'HOUR' } },
      reason: 'invalid_budget',
      message: 'Invalid budget limit 0: it must be an integer above 0',
    },
    {
      overrides: { budget: { limit: 5, unit: 'MINUTE' } },
      action: 'modify',
      reason: 'invalid_budget',
      message: 'Invalid budget unit "MINUTE": it must be HOUR, DAY or TOTAL',
      title: 'should keep the current version of a probe whose new version has an invalid budget',
    },
  ]) {
    it(title ?? `should acknowledge ${reason} with a separate reason`, async () => {
      const probe = {
        id: 'customer-probe',
        version: 1,
        type: 'LOG_PROBE',
        where: { sourceFile: 'customer-file.js', lines: ['1'] },
        ...overrides,
      }
      await onMessage({ action, probe, ackId: 42 })

      sinon.assert.calledOnce(probePort.postMessage)
      const response = probePort.postMessage.firstCall.args[0]
      assert.strictEqual(response.ackId, 42)
      assert.strictEqual(response.reason, reason)
      assert.ok(response.error instanceof Error)
      assert.strictEqual(response.error.name, 'Error')
      assert.match(response.error.message, new RegExp(`^${message}`))
      sinon.assert.calledOnceWithExactly(ackError, sinon.match.instanceOf(Error), probe)
      sinon.assert.notCalled(addBreakpoint)
      sinon.assert.notCalled(modifyBreakpoint)
    })
  }

  for (const action of ['apply', 'modify']) {
    it(`should resolve the default budget of a probe to ${action}`, async () => {
      const probe = { id: 'probe', version: 1, type: 'LOG_PROBE', where: { sourceFile: 'app.js', lines: ['1'] } }

      await onMessage({ action, probe, ackId: 42 })

      sinon.assert.calledOnceWithExactly(action === 'apply' ? addBreakpoint : modifyBreakpoint, {
        ...probe,
        budget: { limit: 10_000, unit: 'HOUR', windowNs: 3_600_000_000_000 },
      })
      sinon.assert.calledOnceWithExactly(probePort.postMessage, { ackId: 42 })
    })
  }

  it('should not validate the budget of a probe to remove', async () => {
    const probe = {
      id: 'probe',
      version: 1,
      type: 'LOG_PROBE',
      where: { sourceFile: 'app.js', lines: ['1'] },
      budget: { limit: 0 },
    }

    await onMessage({ action: 'unapply', probe, ackId: 42 })

    sinon.assert.calledOnceWithExactly(removeBreakpoint, probe)
    sinon.assert.calledOnceWithExactly(probePort.postMessage, { ackId: 42 })
  })

  it('should not assign a known reason to other installation errors', async () => {
    const error = new Error('boom')
    addBreakpoint.rejects(error)
    const probe = { id: 'probe', type: 'LOG_PROBE', where: { sourceFile: 'app.js', lines: ['1'] } }

    await onMessage({ action: 'apply', probe, ackId: 42 })

    sinon.assert.calledOnceWithExactly(probePort.postMessage, { ackId: 42, error, reason: undefined })
    sinon.assert.calledOnceWithExactly(ackError, error, probe)
  })
})
