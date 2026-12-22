'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')

const { describe, it, beforeEach, afterEach } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../../setup/core')

class FakeSocket extends EventEmitter {
  destroy = sinon.spy()
}

function createBaseAgent () {
  return class FakeBaseAgent {
    keepAlive
    maxSockets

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
  let clock
  let config
  let createAgents

  beforeEach(() => {
    clock = sinon.useFakeTimers()
    config = { exporter: { DD_TRACE_AGENT_CONNECT_TIMEOUT_MS: 250 } }
    ;({ createAgents } = proxyquire('../../../src/exporters/common/agents', {
      http: { Agent: createBaseAgent() },
      https: { Agent: createBaseAgent() },
      '../../config': () => config,
    }))
  })

  afterEach(() => {
    clock.restore()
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
        config.exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS = 0
        const agent = createAgents(1)[name]

        const socket = agent.createConnection({})
        clock.tick(10_000)

        sinon.assert.notCalled(socket.destroy)
        assert.strictEqual(clock.countTimers(), 0)
      })

      // The shared agents are created when the module loads, before tracer.init() applies programmatic options.
      it('uses the connect timeout configured when the connection is created', () => {
        config.exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS = 0
        const agent = createAgents(1)[name]
        config.exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS = 100

        const socket = agent.createConnection({})
        clock.tick(100)

        sinon.assert.calledOnce(socket.destroy)
      })
    })
  }
})
