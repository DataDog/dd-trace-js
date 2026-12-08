'use strict'

const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const http = require('node:http')
const net = require('node:net')
const { PassThrough } = require('node:stream')

const msgpack = require('@msgpack/msgpack')
const sinon = require('sinon')

const { FakeCiVisIntake } = require('./ci-visibility-intake')

function fakeChildProcess () {
  const child = new EventEmitter()
  child.exitCode = null
  child.signalCode = null
  child.simulateExit = (code = 0) => {
    child.exitCode = code
    child.emit('exit', code, null)
  }
  return child
}

describe('FakeCiVisIntake.gatherPayloadsUntilChildExit', () => {
  let clock, intake

  beforeEach(async () => {
    intake = await new FakeCiVisIntake().start()
    clock = sinon.useFakeTimers()
  })

  afterEach(() => {
    clock.restore()
    return intake.stop()
  })

  it('runs the assertion once after child exit + grace and resolves on success', async () => {
    const child = fakeChildProcess()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    const promise = intake.gatherPayloadsUntilChildExit(
      child,
      ({ url }) => url === '/api/v2/citestcycle',
      (payloads) => {
        assert.strictEqual(payloads.length, 3)
      },
      { gracePeriod: 50, hardTimeout: 5000, captureOutput: true }
    )

    intake.emit('message', { url: '/api/v2/citestcycle', payload: { i: 1 } })
    intake.emit('message', { url: '/api/v2/citestcycle', payload: { i: 2 } })
    intake.emit('message', { url: '/api/v2/citestcycle', payload: { i: 3 } })
    child.simulateExit(0)

    await Promise.all([clock.tickAsync(50), promise])
    assert.strictEqual(child.stdout.listenerCount('data'), 0)
    assert.strictEqual(child.stderr.listenerCount('data'), 0)
  })

  it('does not resolve before child exit, even when the buffer would satisfy the assertion', async () => {
    const child = fakeChildProcess()
    let assertionRuns = 0
    const promise = intake.gatherPayloadsUntilChildExit(
      child,
      ({ url }) => url === '/api/v2/citestcycle',
      (payloads) => {
        assertionRuns += 1
        assert.strictEqual(payloads.length, 1)
      },
      { gracePeriod: 50, hardTimeout: 5000 }
    )

    intake.emit('message', { url: '/api/v2/citestcycle', payload: { i: 1 } })
    await clock.tickAsync(100)
    assert.strictEqual(assertionRuns, 0, 'onPayload must not run before child exit')

    child.simulateExit(0)
    await Promise.all([clock.tickAsync(50), promise])
    assert.strictEqual(assertionRuns, 1, 'onPayload runs exactly once on the post-exit buffer')
  })

  for (const formerDeadlineMs of [15_000, 30_000]) {
    it(`collects the complete run when payloads arrive after ${formerDeadlineMs}ms`, async () => {
      const child = fakeChildProcess()
      const onPayload = sinon.spy(payloads => assert.strictEqual(payloads.length, 2))
      const promise = intake.gatherPayloadsUntilChildExit(
        child,
        ({ url }) => url === '/api/v2/citestcycle',
        onPayload,
        { gracePeriod: 50, hardTimeout: 70_000 }
      )

      intake.emit('message', { url: '/api/v2/citestcycle', payload: { run: 1 } })
      await clock.tickAsync(formerDeadlineMs + 1)
      assert.strictEqual(onPayload.callCount, 0)

      intake.emit('message', { url: '/api/v2/citestcycle', payload: { run: 2 } })
      child.simulateExit()

      await Promise.all([clock.tickAsync(50), promise])
      assert.strictEqual(onPayload.callCount, 1)
      assert.strictEqual(intake.listenerCount('message'), 0)
      assert.strictEqual(child.listenerCount('exit'), 0)
    })
  }

  it('picks up payloads that arrive during the grace period after child exit', async () => {
    const child = fakeChildProcess()
    const promise = intake.gatherPayloadsUntilChildExit(
      child,
      ({ url }) => url === '/api/v2/citestcycle',
      (payloads) => {
        assert.strictEqual(payloads.length, 2)
      },
      { gracePeriod: 100, hardTimeout: 5000 }
    )

    intake.emit('message', { url: '/api/v2/citestcycle', payload: { i: 1 } })
    child.simulateExit(0)
    setImmediate(() => {
      intake.emit('message', { url: '/api/v2/citestcycle', payload: { i: 2 } })
    })

    await Promise.all([clock.tickAsync(100), promise])
  })

  it('fails when a valid prefix is followed by a duplicate during the grace period', async () => {
    const child = fakeChildProcess()
    const promise = intake.gatherPayloadsUntilChildExit(
      child,
      ({ url }) => url === '/api/v2/citestcycle',
      (payloads) => {
        assert.strictEqual(payloads.length, 1, 'expected exactly one payload')
      },
      { gracePeriod: 50, hardTimeout: 5000 }
    )
    const rejection = assert.rejects(promise, /expected exactly one payload/)

    intake.emit('message', { url: '/api/v2/citestcycle', payload: { i: 1 } })
    child.simulateExit(0)
    setImmediate(() => {
      intake.emit('message', { url: '/api/v2/citestcycle', payload: { i: 1 } })
    })

    await Promise.all([clock.tickAsync(50), rejection])
  })

  it('rejects with a clear error when the child exits without any matching payloads', async () => {
    const child = fakeChildProcess()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    const promise = intake.gatherPayloadsUntilChildExit(
      child,
      () => false,
      () => assert.fail('onPayload must not run when no payloads matched'),
      { gracePeriod: 50, hardTimeout: 5000, captureOutput: true }
    )
    const rejection = assert.rejects(promise, /child exited with no matching payloads/)

    child.simulateExit(1)

    await Promise.all([clock.tickAsync(50), rejection])
    assert.strictEqual(child.stdout.listenerCount('data'), 0)
    assert.strictEqual(child.stderr.listenerCount('data'), 0)
  })

  it('rejects with the caller assertion error when the post-exit buffer fails the assertion', async () => {
    const child = fakeChildProcess()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    const promise = intake.gatherPayloadsUntilChildExit(
      child,
      ({ url }) => url === '/api/v2/citestcycle',
      (payloads) => {
        assert.strictEqual(payloads.length, 5, 'expected five payloads')
      },
      { gracePeriod: 50, hardTimeout: 5000, captureOutput: true }
    )
    const rejection = assert.rejects(promise, /expected five payloads/)

    intake.emit('message', { url: '/api/v2/citestcycle', payload: { i: 1 } })
    child.simulateExit(0)

    await Promise.all([clock.tickAsync(50), rejection])
    assert.strictEqual(child.stdout.listenerCount('data'), 0)
    assert.strictEqual(child.stderr.listenerCount('data'), 0)
  })

  it('settles once on hard timeout when the child does not exit', async () => {
    const child = fakeChildProcess()
    let assertionRuns = 0
    const promise = intake.gatherPayloadsUntilChildExit(
      child,
      () => false,
      () => {
        assertionRuns += 1
      },
      { gracePeriod: 50, hardTimeout: 100 }
    )
    const rejection = assert.rejects(promise, /hard timeout of 100ms/)

    await Promise.all([clock.tickAsync(100), rejection])

    child.simulateExit(0)
    intake.emit('message', { url: '/api/v2/citestcycle', payload: {} })
    await clock.tickAsync(50)

    assert.strictEqual(assertionRuns, 0)
    assert.strictEqual(intake.listenerCount('message'), 0)
    assert.strictEqual(child.listenerCount('exit'), 0)
  })

  it('does not capture child output by default', async () => {
    const child = fakeChildProcess()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    const stdoutListener = sinon.spy()
    const stderrListener = sinon.spy()
    child.stdout.on('data', stdoutListener)
    child.stderr.on('data', stderrListener)
    const promise = intake.gatherPayloadsUntilChildExit(
      child,
      () => false,
      () => assert.fail('onPayload must not run before child exit'),
      { hardTimeout: 100 }
    )
    const stdoutListeners = child.stdout.listeners('data')
    const stderrListeners = child.stderr.listeners('data')
    const rejection = assert.rejects(promise, {
      message: 'gatherPayloadsUntilChildExit: hard timeout of 100ms expired (child still running)',
    })

    child.stdout.write('Output that should not appear in the timeout error\n')
    child.stderr.write('Warning that should not appear in the timeout error\n')

    await Promise.all([clock.tickAsync(100), rejection])
    assert.deepStrictEqual(stdoutListeners, [stdoutListener])
    assert.deepStrictEqual(stderrListeners, [stderrListener])
  })

  it('includes child stdout and stderr in the hard-timeout error when capture is enabled', async () => {
    const child = fakeChildProcess()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    const stdoutListener = sinon.spy()
    const stderrListener = sinon.spy()
    child.stdout.on('data', stdoutListener)
    child.stderr.on('data', stderrListener)
    const promise = intake.gatherPayloadsUntilChildExit(
      child,
      () => false,
      () => assert.fail('onPayload must not run before child exit'),
      { hardTimeout: 100, captureOutput: true }
    )
    const rejection = assert.rejects(promise, {
      message: 'gatherPayloadsUntilChildExit: hard timeout of 100ms expired (child still running)' +
        '\nChild stdout:\nStarting Cypress\nRunning spec\n' +
        '\nChild stderr:\nBrowser warning\n',
    })

    child.stdout.write(Buffer.from('Starting Cypress\n'))
    child.stderr.write('Browser warning\n')
    child.stdout.write('Running spec\n')

    await Promise.all([clock.tickAsync(100), rejection])
    assert.deepStrictEqual(child.stdout.listeners('data'), [stdoutListener])
    assert.deepStrictEqual(child.stderr.listeners('data'), [stderrListener])
    assert.strictEqual(intake.listenerCount('message'), 0)
    assert.strictEqual(child.listenerCount('exit'), 0)
  })

  it('limits timeout diagnostics to the last 64 Ki characters from each output stream', async () => {
    const child = fakeChildProcess()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    const promise = intake.gatherPayloadsUntilChildExit(
      child,
      () => false,
      () => assert.fail('onPayload must not run before child exit'),
      { hardTimeout: 100, captureOutput: true }
    )
    const stdout = 'o'.repeat(64 * 1024 - 1) + '\n'
    const stderr = 'e'.repeat(64 * 1024 - 1) + '\n'
    const rejection = assert.rejects(promise, {
      message: 'gatherPayloadsUntilChildExit: hard timeout of 100ms expired (child still running)' +
        `\nChild stdout:\n${stdout}\nChild stderr:\n${stderr}`,
    })

    child.stdout.write('Discard old stdout\n')
    child.stdout.write(stdout.slice(0, -1))
    child.stdout.write('\n')
    child.stderr.write('Discard old stderr\n')
    child.stderr.write(stderr.slice(0, -1))
    child.stderr.write('\n')

    await Promise.all([clock.tickAsync(100), rejection])
  })

  it('does not surface a hard-timeout error when the child exits just before the backstop', async () => {
    const child = fakeChildProcess()
    const promise = intake.gatherPayloadsUntilChildExit(
      child,
      ({ url }) => url === '/api/v2/citestcycle',
      (payloads) => {
        assert.strictEqual(payloads.length, 1)
      },
      { gracePeriod: 50, hardTimeout: 100 }
    )

    setTimeout(() => {
      intake.emit('message', { url: '/api/v2/citestcycle', payload: {} })
      child.simulateExit(0)
    }, 80)

    await Promise.all([clock.tickAsync(130), promise])
  })

  it('treats a child that already exited as exit + grace', async () => {
    const child = fakeChildProcess()
    child.exitCode = 0

    intake.emit('message', { url: '/api/v2/citestcycle', payload: {} })

    const promise = intake.gatherPayloadsUntilChildExit(
      child,
      ({ url }) => url === '/api/v2/citestcycle',
      () => assert.fail('pre-subscribe payloads must not be captured'),
      { gracePeriod: 50, hardTimeout: 5000 }
    )
    const rejection = assert.rejects(promise, /child exited with no matching payloads/)

    await Promise.all([clock.tickAsync(50), rejection])
  })
})

describe('FakeCiVisIntake.gatherPayloadsUntilChildExit connection drain', () => {
  let clock, intake

  beforeEach(async () => {
    intake = await new FakeCiVisIntake().start()
    // Sockets and Express rely on real immediates; only the drain and response timers are faked.
    clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  afterEach(() => {
    clock.restore()
    return intake.stop()
  })

  async function connect () {
    const accepted = once(intake.server, 'connection')
    const socket = net.connect(intake.port, '127.0.0.1')
    socket.on('error', () => {})
    const [serverSocket] = await accepted
    return { socket, serverSocket }
  }

  /**
   * @param {number} count
   */
  async function waitForTimers (count) {
    while (clock.countTimers() < count) {
      assert.ok(intake.server.listening, 'Intake closed before scheduling the response')
      await new Promise(resolve => setImmediate(resolve))
    }
  }

  it('resolves once the exited child closed its connections, before the grace period', async () => {
    const { socket, serverSocket } = await connect()
    const onPayload = sinon.spy(payloads => assert.strictEqual(payloads.length, 1))
    const child = fakeChildProcess()
    const drained = intake.gatherPayloadsUntilChildExit(
      child,
      ({ url }) => url === '/api/v2/citestcycle',
      onPayload,
      { gracePeriod: 10_000, hardTimeout: 20_000 }
    )

    intake.emit('message', { url: '/api/v2/citestcycle', payload: {} })
    child.simulateExit(0)
    await clock.tickAsync(9999)
    assert.strictEqual(onPayload.callCount, 0, 'an open connection may still carry payloads')

    socket.destroy()
    await once(serverSocket, 'close')
    await drained
    assert.strictEqual(onPayload.callCount, 1)
  })

  it('stops waiting at the grace period for a connection that outlives the child', async () => {
    const { socket } = await connect()
    const child = fakeChildProcess()
    const onPayload = sinon.spy(payloads => assert.strictEqual(payloads.length, 1))
    const promise = intake.gatherPayloadsUntilChildExit(
      child,
      ({ url }) => url === '/api/v2/citestcycle',
      onPayload,
      { gracePeriod: 1000, hardTimeout: 5000 }
    )

    intake.emit('message', { url: '/api/v2/citestcycle', payload: {} })
    child.simulateExit(0)
    await clock.tickAsync(999)
    assert.strictEqual(onPayload.callCount, 0)

    await Promise.all([clock.tickAsync(1), promise])
    assert.strictEqual(onPayload.callCount, 1)
    socket.destroy()
  })

  it('waits for a delayed payload whose client disconnected before the response', async () => {
    intake.setWaitingTime(500)
    const accepted = once(intake.server, 'connection')
    const request = http.request({
      port: intake.port,
      host: '127.0.0.1',
      method: 'POST',
      path: '/api/v2/citestcycle',
      agent: false,
      headers: { 'content-type': 'application/msgpack' },
    })
    request.on('error', () => {})
    request.end(Buffer.from(msgpack.encode({ events: [{ type: 'test' }] })))
    const [serverSocket] = await accepted
    await waitForTimers(1)

    const child = fakeChildProcess()
    const onPayload = sinon.spy(payloads => {
      assert.deepStrictEqual(payloads.map(({ payload }) => payload.events), [[{ type: 'test' }]])
    })
    const promise = intake.gatherPayloadsUntilChildExit(
      child,
      ({ url }) => url === '/api/v2/citestcycle',
      onPayload,
      { gracePeriod: 10_000, hardTimeout: 20_000 }
    )

    request.destroy()
    await once(serverSocket, 'close')
    child.simulateExit(0)
    await clock.tickAsync(499)
    assert.strictEqual(onPayload.callCount, 0, 'the delayed payload has not been emitted yet')

    await Promise.all([clock.tickAsync(1), promise])
    assert.strictEqual(onPayload.callCount, 1)
  })

  it('cancels a pending drain on stop without running the assertion', async () => {
    await connect()
    const child = fakeChildProcess()
    const onPayload = sinon.spy()
    const unhandledRejections = []
    const onUnhandledRejection = (reason) => unhandledRejections.push(reason)
    process.on('unhandledRejection', onUnhandledRejection)

    try {
      const promise = intake.gatherPayloadsUntilChildExit(
        child,
        ({ url }) => url === '/api/v2/citestcycle',
        onPayload,
        { gracePeriod: 10_000, hardTimeout: 20_000 }
      )

      intake.emit('message', { url: '/api/v2/citestcycle', payload: {} })
      child.simulateExit(0)
      await clock.tickAsync(1)
      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(clock.countTimers(), 1, 'only the drain deadline is left')

      await intake.stop()
      assert.strictEqual(clock.countTimers(), 0)
      await assert.rejects(promise, /FakeCiVisIntake stopped/)

      await clock.tickAsync(10_000)
      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(onPayload.callCount, 0)
      assert.deepStrictEqual(unhandledRejections, [])
    } finally {
      process.off('unhandledRejection', onUnhandledRejection)
    }
  })
})

describe('FakeCiVisIntake.stop', () => {
  it('closes pending media requests before resolving', async () => {
    const intake = await new FakeCiVisIntake().start()
    intake.setMediaResponsesPending()
    const received = once(intake.server, 'request')
    const request = http.request({
      port: intake.port,
      method: 'POST',
      path: '/api/v2/ci/test-runs/123/media',
      headers: { 'content-length': 0 },
    })
    request.on('error', () => {})
    const closed = new Promise(resolve => request.once('close', resolve))
    request.end()

    try {
      await received
      await intake.stop()
      await closed
      assert.strictEqual(request.destroyed, true)
      assert.strictEqual(intake.server.listening, false)
    } finally {
      request.destroy()
      await intake.stop()
    }
  })
})
