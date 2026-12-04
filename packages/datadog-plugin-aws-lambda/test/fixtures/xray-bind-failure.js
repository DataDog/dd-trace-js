'use strict'

const assert = require('node:assert/strict')
const dgram = require('node:dgram')
const { errorMonitor, once } = require('node:events')

const { addMetadata } = require('../../src/xray')

const createSocket = dgram.createSocket

async function main () {
  const daemon = createSocket('udp4')
  let client, closed, bindError
  let closeAttempts = 0
  try {
    const listening = once(daemon, 'listening')
    daemon.bind(0, '127.0.0.1')
    await listening
    const port = daemon.address().port
    process.env._X_AMZN_TRACE_ID = 'Root=1-5e272390-8c398be037738dc042009320;Parent=94ae789b969f1cc5;Sampled=1'
    process.env.AWS_XRAY_DAEMON_ADDRESS = `127.0.0.1:${port}`
    dgram.createSocket = type => {
      const socket = createSocket(type)
      if (client) return socket
      client = socket
      const bind = socket.bind
      // Force send()'s automatic bind to collide with the real daemon. Node and the kernel
      // produce EADDRINUSE; errorMonitor observes it without handling an otherwise unhandled error.
      socket.bind = () => bind.call(socket, { port, address: '127.0.0.1', exclusive: true })
      socket.once(errorMonitor, error => { bindError = error.code })
      closed = new Promise(resolve => socket.once('close', resolve))
      const close = socket.close
      socket.close = function (...args) {
        closeAttempts++
        return close.apply(this, args)
      }
      return socket
    }
    addMetadata({ attempt: 'bind failure' })
    await closed
    assert.strictEqual(bindError, 'EADDRINUSE')
    assert.strictEqual(closeAttempts, 1)
    const received = once(daemon, 'message')
    addMetadata({ attempt: 'recovered' })
    const [message] = await received
    assert.deepStrictEqual(JSON.parse(message.toString().split('\n')[1]).metadata.datadog,
      { trace: { attempt: 'recovered' } })
    process.stdout.write(JSON.stringify({ bindError, closeAttempts, recovered: true }) + '\n')
  } finally {
    dgram.createSocket = createSocket
    daemon.close()
  }
}

main().catch(error => {
  process.stderr.write(error.stack + '\n')
  process.exitCode = 1
})
