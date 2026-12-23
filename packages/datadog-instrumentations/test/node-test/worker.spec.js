'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')

const sinon = require('sinon')

const { CONFIGURATION_COMMAND, Worker } = require('../../src/node-test/worker')

describe('node:test worker', () => {
  let originals
  let send
  let worker

  beforeEach(async () => {
    originals = {
      connected: Object.getOwnPropertyDescriptor(process, 'connected'),
      send: Object.getOwnPropertyDescriptor(process, 'send'),
    }
    send = sinon.stub()
    Object.defineProperty(process, 'connected', { value: true, configurable: true })
    Object.defineProperty(process, 'send', { value: send, configurable: true })

    const listeners = process.listeners('uncaughtExceptionMonitor')
    worker = new Worker('on')
    for (const listener of process.listeners('uncaughtExceptionMonitor')) {
      if (!listeners.includes(listener)) process.off('uncaughtExceptionMonitor', listener)
    }
    process.emit('internalMessage', { cmd: CONFIGURATION_COMMAND, configuration: {}, frameworkVersion: '1.0.0' })
    await worker.prepare()
  })

  afterEach(() => {
    for (const [name, descriptor] of Object.entries(originals)) {
      if (descriptor) {
        Object.defineProperty(process, name, descriptor)
      } else {
        delete process[name]
      }
    }
  })

  it('does not end the reporter before the failures of suites are sent', async () => {
    const reporter = new EventEmitter()
    const end = sinon.spy()
    reporter.end = end
    const root = { reporter }

    worker.reportSuiteFailure({ error: new Error('could not declare') })
    worker.finishRoot(root, () => reporter.end())
    await new Promise(setImmediate)
    sinon.assert.calledOnce(send)
    assert.equal(send.firstCall.args[0][1].message, 'could not declare')
    sinon.assert.notCalled(end)

    send.firstCall.args[1]()
    await new Promise(setImmediate)
    sinon.assert.calledOnce(end)
  })
})
