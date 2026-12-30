'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')

const { describe, it, beforeEach, afterEach } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../../setup/core')

const { settings } = require('../../../src/exporters/common/settings')

class FakeSocket extends EventEmitter {
  destroy = sinon.spy()
}

function createBaseAgent () {
  return class FakeBaseAgent {
    keepAlive
    maxSockets

    /**
     * @param {{ keepAlive: boolean, maxSockets: number }} options
     */
    constructor ({ keepAlive, maxSockets }) {
      this.keepAlive = keepAlive
      this.maxSockets = maxSockets
    }

    createConnection () {
      return new FakeSocket()
    }
  }
}

describe('exporter agents', () => {
  const { connectTimeoutMs } = settings
  let clock
  let createAgents

  beforeEach(() => {
    clock = sinon.useFakeTimers()
    settings.connectTimeoutMs = 250
    ;({ createAgents } = proxyquire('../../../src/exporters/common/agents', {
      http: { Agent: createBaseAgent() },
      https: { Agent: createBaseAgent() },
    }))
  })

  afterEach(() => {
    clock.restore()
    settings.connectTimeoutMs = connectTimeoutMs
  })

  for (const name of ['httpAgent', 'httpsAgent']) {
    describe(name, () => {
      it('destroys a socket that has not connected in time with a retriable ETIMEDOUT', () => {
        const agent = createAgents(1)[name]

        const socket = agent.createConnection({})
        clock.tick(249)
        sinon.assert.notCalled(socket.destroy)
        clock.tick(1)

        sinon.assert.calledOnce(socket.destroy)
        const [error] = socket.destroy.firstCall.args
        assert.strictEqual(error.code, 'ETIMEDOUT')
        assert.strictEqual(error.message, 'Connection timed out after 250ms')
      })

      // A blocked event loop, such as synchronous module loading at startup, must not use up the timeout before
      // the connect has had time to run.
      it('gives the connect at least half the timeout after the event loop was blocked', () => {
        const agent = createAgents(1)[name]

        const socket = agent.createConnection({})
        clock.jump(1000)
        sinon.assert.notCalled(socket.destroy)
        clock.tick(124)
        sinon.assert.notCalled(socket.destroy)
        clock.tick(1)

        sinon.assert.calledOnce(socket.destroy)
      })

      it('applies the connect timeout to pools with several sockets', () => {
        const socket = createAgents(16)[name].createConnection({})
        clock.tick(250)

        sinon.assert.calledOnce(socket.destroy)
      })

      it('leaves a socket alone once it connects', () => {
        const agent = createAgents(1)[name]

        const socket = agent.createConnection({})
        socket.emit('connect')
        clock.tick(10_000)

        sinon.assert.notCalled(socket.destroy)
        assert.strictEqual(clock.countTimers(), 0)
      })

      it('clears the timer when the socket closes before connecting', () => {
        const agent = createAgents(1)[name]

        const socket = agent.createConnection({})
        socket.emit('close')
        clock.tick(10_000)

        sinon.assert.notCalled(socket.destroy)
        assert.strictEqual(clock.countTimers(), 0)
      })

      it('does not time out connections when the connect timeout is 0', () => {
        settings.connectTimeoutMs = 0
        const agent = createAgents(1)[name]

        const socket = agent.createConnection({})
        clock.tick(10_000)

        sinon.assert.notCalled(socket.destroy)
        assert.strictEqual(clock.countTimers(), 0)
      })

      // The shared agents are created when the module loads, before tracer.init() applies the configuration.
      it('uses the connect timeout configured when the connection is created', () => {
        settings.connectTimeoutMs = 0
        const agent = createAgents(1)[name]
        settings.connectTimeoutMs = 100

        const socket = agent.createConnection({})
        clock.tick(100)

        sinon.assert.calledOnce(socket.destroy)
      })
    })
  }
})
