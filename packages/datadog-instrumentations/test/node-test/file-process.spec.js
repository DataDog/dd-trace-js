'use strict'

const assert = require('node:assert/strict')
const { ChildProcess, spawn } = require('node:child_process')
const { once } = require('node:events')

const { startFileProcess } = require('../../src/node-test/file-process')

const originalSpawn = ChildProcess.prototype.spawn

describe('node:test file process', () => {
  /**
   * @param {() => unknown} start
   * @param {(message: unknown) => void} [onMessage]
   */
  function run (start, onMessage = () => {}) {
    let disconnected
    const result = startFileProcess({
      start,
      configuration: { testSuite: 'suite.js' },
      frameworkVersion: '24.0.0',
      onMessage,
      onConnect: promise => { disconnected = promise },
    })
    return { result, disconnected }
  }

  it('connects to the process and marks it as a worker', async () => {
    const messages = []
    const script = 'process.send([1, process.env._DD_TEST_OPTIMIZATION_NODE_TEST_WORKER], () => process.disconnect())'
    const { result: child, disconnected } = run(
      () => spawn(process.execPath, ['-e', script], { env: {}, stdio: ['pipe', 'pipe', 'pipe'] }),
      message => messages.push(message)
    )
    assert.equal(ChildProcess.prototype.spawn, originalSpawn)
    await Promise.all([disconnected, once(child, 'exit')])

    assert.deepEqual(messages, [[1, '1']])
  })

  it('only changes the first process', async () => {
    const start = () => spawn(process.execPath, ['-e', ''], { stdio: ['pipe', 'pipe', 'pipe'] })
    const { result: [first, second] } = run(() => [start(), start()])

    assert.equal(typeof first.send, 'function')
    assert.equal(second.send, undefined)
    await Promise.all([once(first, 'exit'), once(second, 'exit')])
  })

  it('restores spawn when no process starts', () => {
    assert.throws(() => run(() => { throw new Error('cancelled') }), { message: 'cancelled' })
    assert.equal(ChildProcess.prototype.spawn, originalSpawn)
  })
})
