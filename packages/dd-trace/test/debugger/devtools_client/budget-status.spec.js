'use strict'

const { EventEmitter } = require('node:events')

const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')
require('../../setup/mocha')

const MINUTE_MS = 60_000

describe('budget status', function () {
  /** @type {sinon.SinonFakeTimers} */
  let clock
  /** @type {EventEmitter} */
  let budgetPort
  /** @type {Map<number, object>} */
  let samplingIndexToProbe
  /** @type {sinon.SinonStub} */
  let ackBudgetExceeded
  /** @type {sinon.SinonStub} */
  let ackBudgetEmitting

  const probe = { id: 'probe-1', version: 0, samplingIndex: 7, budget: { limit: 5, unit: 'HOUR' } }

  beforeEach(function () {
    clock = sinon.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
    budgetPort = new EventEmitter()
    samplingIndexToProbe = new Map([[probe.samplingIndex, probe]])
    ackBudgetExceeded = sinon.stub().returns(true)
    ackBudgetEmitting = sinon.stub().returns(true)

    const load = proxyquire.noCallThru()
    load('../../../src/debugger/devtools_client/budget-status', {
      'node:worker_threads': { workerData: { budgetPort } },
      './state': { samplingIndexToProbe },
      './status': { ackBudgetExceeded, ackBudgetEmitting },
      './log': { error: sinon.spy() },
    })
  })

  afterEach(function () {
    clock.restore()
  })

  /**
   * Receive a budget change from the probe sampler.
   *
   * @param {boolean} exhausted - Whether the budget became exhausted, or the probe emits again.
   * @param {number} [probeIndex] - The sampling index of the probe.
   */
  function budgetChanged (exhausted, probeIndex = probe.samplingIndex) {
    budgetPort.emit('message', { probeIndex, exhausted })
  }

  it('should report an exhausted budget right away', function () {
    budgetChanged(true)

    sinon.assert.calledOnceWithExactly(ackBudgetExceeded, probe)
    sinon.assert.notCalled(ackBudgetEmitting)
  })

  it('should ignore the budget changes of a probe that has been removed', function () {
    budgetChanged(true, 8)

    sinon.assert.notCalled(ackBudgetExceeded)
  })

  it('should report a change right away once a minute has passed since the last report', function () {
    budgetChanged(true)
    clock.tick(MINUTE_MS)
    budgetChanged(false)

    sinon.assert.calledOnceWithExactly(ackBudgetEmitting, probe)
  })

  it('should report a change made within a minute of the last report at the end of that minute', function () {
    budgetChanged(true)
    clock.tick(10_000)
    budgetChanged(false)

    clock.tick(MINUTE_MS - 10_000 - 1)
    sinon.assert.notCalled(ackBudgetEmitting)
    clock.tick(1)
    sinon.assert.calledOnceWithExactly(ackBudgetEmitting, probe)

    // The report starts a new minute
    budgetChanged(true)
    sinon.assert.calledOnce(ackBudgetExceeded)
    clock.tick(MINUTE_MS)
    sinon.assert.calledTwice(ackBudgetExceeded)
  })

  it('should only report the last of the changes made within a minute', function () {
    budgetChanged(true)
    clock.tick(10_000)
    budgetChanged(false)
    budgetChanged(true)
    budgetChanged(false)

    clock.tick(MINUTE_MS)

    sinon.assert.calledOnce(ackBudgetExceeded)
    sinon.assert.calledOnce(ackBudgetEmitting)
  })

  it('should not report changes made within a minute that cancel each other out', function () {
    budgetChanged(true)
    clock.tick(10_000)
    budgetChanged(false)
    budgetChanged(true)

    clock.tick(MINUTE_MS)

    sinon.assert.calledOnce(ackBudgetExceeded)
    sinon.assert.notCalled(ackBudgetEmitting)
  })

  it('should not report a delayed change of a probe removed in the meantime', function () {
    budgetChanged(true)
    clock.tick(10_000)
    budgetChanged(false)
    samplingIndexToProbe.delete(probe.samplingIndex)

    clock.tick(MINUTE_MS)

    sinon.assert.notCalled(ackBudgetEmitting)
  })

  it('should report the changes of each probe separately', function () {
    const otherProbe = { ...probe, id: 'probe-2', samplingIndex: 8 }
    samplingIndexToProbe.set(otherProbe.samplingIndex, otherProbe)

    budgetChanged(true)
    budgetChanged(true, otherProbe.samplingIndex)

    sinon.assert.calledTwice(ackBudgetExceeded)
    sinon.assert.calledWithExactly(ackBudgetExceeded.secondCall, otherProbe)
  })

  it('should try to report a change again a minute after it could not be queued', function () {
    ackBudgetExceeded.returns(false)
    budgetChanged(true)
    sinon.assert.calledOnce(ackBudgetExceeded)

    clock.tick(MINUTE_MS)
    sinon.assert.calledTwice(ackBudgetExceeded)

    ackBudgetExceeded.returns(true)
    clock.tick(MINUTE_MS)
    sinon.assert.calledThrice(ackBudgetExceeded)

    // Once queued, the change is not reported again
    clock.tick(MINUTE_MS)
    sinon.assert.calledThrice(ackBudgetExceeded)
  })

  it('should stop trying to report a change once the probe has been removed', function () {
    ackBudgetExceeded.returns(false)
    budgetChanged(true)
    samplingIndexToProbe.delete(probe.samplingIndex)

    clock.tick(MINUTE_MS)

    sinon.assert.calledOnce(ackBudgetExceeded)
  })
})
