'use strict'

const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const http = require('node:http')
const path = require('node:path')

const Mocha = require('mocha')
const { afterEach, describe, it } = Mocha
const sinon = require('sinon')

const { FakeCiVisIntake } = require('./ci-visibility-intake')
const {
  createParallelIt,
  execInProcessGroup,
  spawnPluginIntegrationTestProcAndExpectExit,
  spawnProcAndExpectExit,
  stopProc,
  withReceiver,
} = require('./helpers')

describe('spawnProcAndExpectExit', () => {
  let proc

  afterEach(async () => {
    sinon.restore()
    await stopProc(proc)
  })

  it('returns the process before it exits', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const noopLoader = path.join(process.cwd(), 'integration-tests/appsec/esm-app/custom-noop-hooks.mjs')
    const completed = spawnPluginIntegrationTestProcAndExpectExit(
      process.cwd(),
      'unused',
      0,
      { NODE_OPTIONS: `--loader=${noopLoader}` },
      ['-e', 'process.exit(0)'],
      undefined,
      100
    )
    proc = completed.proc

    assert.notStrictEqual(proc.pid, undefined)
    await completed
    assert.strictEqual(clock.countTimers(), 0)
  })

  it('stops a process that does not exit before its deadline', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const timeoutMs = 100
    const completed = spawnProcAndExpectExit('unused', {
      execArgv: ['-e', 'setInterval(() => {}, 1_000)'],
      silent: true,
    }, undefined, undefined, timeoutMs)
    proc = completed.proc

    await once(proc, 'spawn')

    const rejected = assert.rejects(completed, {
      code: 'ERR_PROCESS_TIMEOUT',
      message: `Process did not exit within ${timeoutMs} ms.`,
    })
    clock.tick(timeoutMs)

    await rejected
    assert.notStrictEqual(proc.signalCode, null)
  })

  it('rejects when the process cannot start', async () => {
    const completed = spawnProcAndExpectExit('unused', {
      cwd: path.join(__dirname, 'does-not-exist'),
      silent: true,
    })
    proc = completed.proc

    await assert.rejects(completed, { code: 'ENOENT' })
    proc = undefined
  })

  it('rejects when the process exits with a nonzero status', async () => {
    const completed = spawnProcAndExpectExit('unused', {
      execArgv: ['-e', 'process.exit(1)'],
      silent: true,
    })
    proc = completed.proc

    await assert.rejects(completed, {
      message: 'Process exited with status code 1.',
    })
  })

  it('rejects when a timed out process cannot be stopped', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const completed = spawnProcAndExpectExit('unused', {
      execArgv: ['-e', 'setInterval(() => {}, 1_000)'],
      silent: true,
    }, undefined, undefined, 100)
    proc = completed.proc

    await once(proc, 'spawn')
    const kill = sinon.stub(proc, 'kill')
    kill.onFirstCall().callsFake(() => {
      proc.emit('error', new Error('late process error'))
      return true
    })
    kill.onSecondCall().returns(true)
    const rejected = assert.rejects(completed, {
      message: `Process ${proc.pid} did not exit after SIGKILL`,
    })
    await clock.tickAsync(4_100)

    await rejected
    assert.strictEqual(kill.callCount, 2)
  })
})

describe('execInProcessGroup', () => {
  const posixIt = process.platform === 'win32' ? it.skip : it

  posixIt('drains output without a consumer', async () => {
    const proc = execInProcessGroup(`node -e "process.stdout.write(Buffer.alloc(${256 * 1024}))"`)

    try {
      await once(proc, 'close')
      assert.strictEqual(proc.exitCode, 0)
    } finally {
      await stopProc(proc)
    }
  })

  posixIt('stops the shell and its descendants', async () => {
    const proc = execInProcessGroup('node -e "' +
      "process.on('SIGTERM', () => { process.stdout.write('stopped'); process.exit(0) }); " +
      "process.stdout.write('ready'); setInterval(() => {}, 1000)" + '"')
    let output = ''
    proc.stdout.on('data', chunk => { output += chunk })

    try {
      await once(proc.stdout, 'data')
      await stopProc(proc)

      assert.strictEqual(output, 'readystopped')
      assert.ok(proc.stdout.destroyed, 'child pipes must close before cleanup resolves')
      assert.ok(proc.exitCode !== null || proc.signalCode !== null, 'shell must exit before cleanup resolves')
    } finally {
      await stopProc(proc)
    }
  })

  posixIt('bounds cleanup when an escaped descendant keeps output open', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const proc = execInProcessGroup('node -e "' +
      "const { spawn } = require('node:child_process'); " +
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], " +
      "{ detached: true, stdio: ['ignore', process.stdout, process.stderr] }); " +
      'process.stdout.write(String(child.pid), () => process.exit(0))' + '"')
    let escapedPid

    try {
      const exited = proc.exitCode === null && proc.signalCode === null ? once(proc, 'exit') : Promise.resolve()
      const [[chunk]] = await Promise.all([once(proc.stdout, 'data'), exited])
      escapedPid = Number(chunk)
      const stopped = assert.rejects(stopProc(proc, { timeoutMs: 100 }), {
        message: `Process group ${proc.pid} did not close after SIGKILL`,
      })

      await clock.tickAsync(200)
      await stopped
    } finally {
      clock.restore()
      const closed = proc.stdout.destroyed ? undefined : once(proc, 'close')
      try {
        if (escapedPid) process.kill(-escapedPid, 'SIGKILL')
      } catch (error) {
        assert.strictEqual(error.code, 'ESRCH')
      }
      if (closed) await closed
    }
  })
})

describe('withReceiver', () => {
  for (const exitCode of [0, 1]) {
    it(`preserves compound commands when the first command exits with ${exitCode}`, async () => {
      const runTest = withReceiver(async (receiver, run) => {
        let output = ''
        const proc = run(
          `node -e "process.exit(${exitCode})" && node -e "process.stdout.write('second command')"`
        )
        proc.stdout.on('data', chunk => { output += chunk })
        const [code] = await once(proc, 'close')
        assert.strictEqual(code, exitCode)
        assert.strictEqual(output, exitCode === 0 ? 'second command' : '')
      })
      await runTest()
    })
  }

  // POSIX process groups are unavailable on Windows.
  const posixIt = process.platform === 'win32' ? it.skip : it
  for (const compound of [false, true]) {
    for (const fails of [false, true]) {
      posixIt(`stops ${compound ? 'compound' : 'simple'} command children when the body ${fails ? 'fails' : 'passes'}`,
        async () => {
          let proc
          let output = ''
          const error = new Error('test body failed')
          const runTest = withReceiver(async (receiver, run) => {
            const prefix = compound ? 'node -e "process.exit(0)" && ' : ''
            proc = run(prefix + 'node -e "' +
              "process.on('SIGTERM', () => { process.stdout.write('stopped'); process.exit(0) }); " +
              "process.stdout.write('ready'); setInterval(() => {}, 1000)" + '"')
            proc.stdout.on('data', chunk => { output += chunk })
            await once(proc.stdout, 'data')
            if (fails) throw error
          })

          try {
            if (fails) await assert.rejects(runTest(), error)
            else await runTest()
            assert.strictEqual(output, 'readystopped')
            assert.ok(proc.stdout.destroyed, 'child pipes must close before cleanup resolves')
            assert.ok(proc.exitCode !== null || proc.signalCode !== null, 'shell must exit before cleanup resolves')
          } finally {
            await stopProc(proc)
          }
        })
    }
  }

  posixIt('stops a child that ignores SIGTERM after its shell exits', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let proc
    let ready
    const started = new Promise(resolve => { ready = resolve })
    const runTest = withReceiver(async (receiver, run) => {
      proc = run('node -e "process.exit(0)" && node -e "' +
        "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000)" + '"')
      await once(proc.stdout, 'data')
      ready()
    })
    const stopped = runTest()

    try {
      await Promise.all([stopped, started.then(() => clock.tickAsync(2_000))])
      assert.ok(proc.stdout.destroyed, 'surviving child must close its pipes before cleanup resolves')
      assert.strictEqual(clock.countTimers(), 0)
    } finally {
      clock.restore()
      await stopProc(proc)
    }
  })

  posixIt('propagates subprocess cleanup failures and still stops the receiver', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let proc
    let escapedPid
    let activeReceiver
    let ready
    const started = new Promise(resolve => { ready = resolve })
    const runTest = withReceiver(async (receiver, run) => {
      activeReceiver = receiver
      proc = run('node -e "' +
        "const { spawn } = require('node:child_process'); " +
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], " +
        "{ detached: true, stdio: ['ignore', process.stdout, process.stderr] }); " +
        'process.stdout.write(String(child.pid), () => process.exit(0))' + '"')
      const exited = proc.exitCode === null && proc.signalCode === null ? once(proc, 'exit') : Promise.resolve()
      const [[chunk]] = await Promise.all([once(proc.stdout, 'data'), exited])
      escapedPid = Number(chunk)
      ready()
    })

    const rejected = assert.rejects(runTest(), (error) => {
      assert.strictEqual(error.message, `Process group ${proc.pid} did not close after SIGKILL`)
      return true
    })

    try {
      await started
      await clock.tickAsync(4_000)
      await rejected
      assert.strictEqual(activeReceiver.server.listening, false, 'receiver must stop even if stopProc rejects')
    } finally {
      clock.restore()
      const closed = !proc || proc.stdout.destroyed ? undefined : once(proc, 'close')
      try {
        if (escapedPid) process.kill(-escapedPid, 'SIGKILL')
      } catch (error) {
        assert.strictEqual(error.code, 'ESRCH')
      }
      if (closed) await closed
    }
  })

  it('preserves a failure and starts a fresh retry after closing a pending request', async () => {
    const mocha = new Mocha({ reporter: class {} })
    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, {
      withReceiver: true,
    })
    const error = new Error('original assertion')
    const requests = []
    const retryErrors = []
    let attempts = 0

    parallelIt('pending request', async (receiver) => {
      attempts++
      if (attempts === 2) return
      receiver.setMediaResponsesPending()
      const received = once(receiver.server, 'request')
      const request = http.request({
        port: receiver.port,
        method: 'POST',
        path: '/api/v2/ci/test-runs/123/media',
        headers: { 'content-length': 0 },
      })
      requests.push(request)
      request.on('error', () => {})
      request.end()
      await received
      throw error
    }, { retries: 1 })

    try {
      const failures = await new Promise(resolve => {
        mocha.run(resolve).on('retry', (test, error) => retryErrors.push(error))
      })
      assert.strictEqual(failures, 0)
      assert.strictEqual(attempts, 2)
      assert.deepStrictEqual(retryErrors, [error])
    } finally {
      mocha.dispose()
      for (const request of requests) request.destroy()
    }
  })
})

describe('createParallelIt', () => {
  it('assigns complete concurrency batches to each shard', async () => {
    for (const [index, expected] of [
      [0, ['first', 'second']],
      [1, ['third', 'last']],
    ]) {
      const mocha = new Mocha({ reporter: class {} })
      const started = []
      let suite = mocha.suite
      const mochaIt = (name, fn) => {
        const test = new Mocha.Test(name, fn)
        suite.addTest(test)
        return test
      }
      const parallelIt = createParallelIt(mochaIt, { shard: { index, count: 2 } })

      parallelIt('first', async () => { started.push('first') })
      parallelIt('second', async () => { started.push('second') })
      parallelIt('third', async () => { started.push('third') })
      parallelIt('last', async () => { started.push('last') })
      suite = Mocha.Suite.create(mocha.suite, 'nested')
      parallelIt('nested first', async () => { started.push('nested first') })
      parallelIt('nested second', async () => { started.push('nested second') })
      parallelIt('nested third', async () => { started.push('nested third') })
      parallelIt('nested last', async () => { started.push('nested last') })

      try {
        const failures = await new Promise(resolve => mocha.run(resolve))
        assert.strictEqual(failures, 0)
        assert.deepStrictEqual(started.sort(), [
          ...expected,
          ...expected.map(name => `nested ${name}`),
        ].sort())
      } finally {
        mocha.dispose()
      }
    }
  })

  it('prioritizes retries over scenarios waiting in the pool', async () => {
    const mocha = new Mocha({ reporter: class {} })
    const started = []
    let attempts = 0

    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 1 })

    parallelIt('retried', async () => {
      started.push(`retried ${++attempts}`)
      if (attempts === 1) throw new Error('retry me')
    }, { retries: 1 })
    parallelIt('first queued', async () => {
      started.push('first queued')
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    parallelIt('last queued', async () => { started.push('last queued') })

    try {
      const failures = await new Promise(resolve => mocha.run(resolve))
      assert.strictEqual(failures, 0)
      assert.deepStrictEqual(started, [
        'retried 1',
        'first queued',
        'retried 2',
        'last queued',
      ])
    } finally {
      mocha.dispose()
    }
  })

  it('does not retry a failure before Mocha observes it', async () => {
    const mocha = new Mocha({ reporter: class {} })
    let attempts = 0

    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 2 })

    parallelIt('slow', async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    parallelIt('fails before its wrapper runs', async () => {
      attempts++
      throw new Error('expected failure')
    })

    try {
      const failures = await new Promise(resolve => mocha.run(resolve))
      assert.strictEqual(failures, 1)
      assert.strictEqual(attempts, 1)
    } finally {
      mocha.dispose()
    }
  })

  it('honors Mocha grep and invert filters when scheduling scenarios', async () => {
    for (const [invert, expected] of [
      [false, ['selected scenario']],
      [true, ['excluded scenario', 'another excluded scenario']],
    ]) {
      const mocha = new Mocha({
        reporter: class {},
        grep: /selected scenario/,
        invert,
      })
      const started = []
      const parallelIt = createParallelIt((name, fn) => {
        const test = new Mocha.Test(name, fn)
        mocha.suite.addTest(test)
        return test
      }, { concurrency: 3 })

      parallelIt('selected scenario', async () => { started.push('selected scenario') })
      parallelIt('excluded scenario', async () => { started.push('excluded scenario') })
      parallelIt('another excluded scenario', async () => { started.push('another excluded scenario') })

      try {
        const failures = await new Promise(resolve => mocha.run(resolve))
        assert.strictEqual(failures, 0)
        assert.deepStrictEqual(started.sort(), expected.sort())
      } finally {
        mocha.dispose()
      }
    }
  })

  it('skips pending scenarios when launching a suite', async () => {
    const mocha = new Mocha({ reporter: class {} })
    const started = []
    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 2 })

    parallelIt('active scenario', async () => { started.push('active scenario') })
    const pendingTest = parallelIt('pending scenario', async () => { started.push('pending scenario') })
    pendingTest.pending = true

    try {
      const failures = await new Promise(resolve => mocha.run(resolve))
      assert.strictEqual(failures, 0)
      assert.deepStrictEqual(started, ['active scenario'])
    } finally {
      mocha.dispose()
    }
  })

  it('releases scheduler slots when scenarios time out', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const timeoutMs = 5_000
    const mocha = new Mocha({ reporter: class {}, timeout: timeoutMs })
    const started = []
    const passed = []
    let markFirstStarted
    let markSecondStarted
    const firstStarted = new Promise(resolve => { markFirstStarted = resolve })
    const secondStarted = new Promise(resolve => { markSecondStarted = resolve })
    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 2 })

    parallelIt('hangs first', () => {
      started.push('hangs first')
      markFirstStarted()
      return new Promise(() => {})
    })
    parallelIt('hangs second', () => {
      started.push('hangs second')
      markSecondStarted()
      return new Promise(() => {})
    })
    parallelIt('queued scenario runs after timeout', async () => {
      started.push('queued scenario runs after timeout')
    })

    try {
      const runDone = new Promise(resolve => {
        mocha.run(resolve).on('pass', test => passed.push(test.title))
      })
      await Promise.all([firstStarted, secondStarted])
      assert.deepStrictEqual(started, ['hangs first', 'hangs second'])

      await clock.tickAsync(timeoutMs)
      const failures = await runDone
      assert.strictEqual(failures, 2)
      assert.deepStrictEqual(passed, ['queued scenario runs after timeout'])
      assert.deepStrictEqual(started, [
        'hangs first',
        'hangs second',
        'queued scenario runs after timeout',
      ])
      assert.strictEqual(clock.countTimers(), 0)
    } finally {
      clock.restore()
      mocha.dispose()
    }
  })

  it('preserves the timeout failure when cleanup finishes after the deadline', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const timeoutMs = 5_000
    const mocha = new Mocha({ reporter: class {}, timeout: timeoutMs })
    const failedMessages = []
    let markInCleanup
    let finishCleanup
    const inCleanup = new Promise(resolve => { markInCleanup = resolve })
    const cleanupPromise = new Promise(resolve => { finishCleanup = resolve })
    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 1 })

    parallelIt('times out during cleanup', async (_signal, registerCleanup) => {
      registerCleanup(() => cleanupPromise)
      markInCleanup()
      await cleanupPromise
    })

    try {
      const runDone = new Promise(resolve => {
        mocha.run(resolve).on('fail', (_test, err) => failedMessages.push(err.message))
      })
      await inCleanup
      await clock.tickAsync(timeoutMs)
      finishCleanup()

      const failures = await runDone
      assert.strictEqual(failures, 1)
      assert.deepStrictEqual(failedMessages, [`Timeout of ${timeoutMs}ms exceeded.`])
      assert.strictEqual(clock.countTimers(), 0)
    } finally {
      clock.restore()
      mocha.dispose()
    }
  })

  const posixIt = process.platform === 'win32' ? it.skip : it
  posixIt('cleans up timed-out withReceiver subprocesses so queued scenarios run', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const timeoutMs = 5_000
    const mocha = new Mocha({ reporter: class {}, timeout: timeoutMs })
    const procs = []
    const receivers = []
    const passed = []
    const readyPromises = []
    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 2, withReceiver: true })

    for (const label of ['hung child 1', 'hung child 2']) {
      let markReady
      readyPromises.push(new Promise(resolve => { markReady = resolve }))
      parallelIt(label, async (receiver, run) => {
        receivers.push(receiver)
        const proc = run('node -e "process.stdout.write(\'ready\'); setInterval(() => {}, 1000)"')
        procs.push(proc)
        await once(proc.stdout, 'data')
        markReady()
        await once(proc, 'exit')
      })
    }
    parallelIt('queued scenario after hung children', async (receiver) => {
      assert.ok(receiver.port > 0)
    })

    try {
      const runDone = new Promise(resolve => {
        mocha.run(resolve).on('pass', test => passed.push(test.title))
      })
      await Promise.all(readyPromises)
      await clock.tickAsync(timeoutMs)

      const failures = await runDone
      assert.strictEqual(failures, 2)
      assert.deepStrictEqual(passed, ['queued scenario after hung children'])
      assert.strictEqual(procs.length, 2)
      for (const proc of procs) {
        assert.ok(proc.stdout.destroyed, 'timed-out child pipes must close on cleanup')
        assert.ok(proc.exitCode !== null || proc.signalCode !== null, 'timed-out child must exit')
      }
      for (const receiver of receivers) {
        assert.strictEqual(receiver.server.listening, false, 'timed-out receiver server must stop')
      }
      assert.strictEqual(clock.countTimers(), 0)
    } finally {
      clock.restore()
      mocha.dispose()
      await Promise.allSettled(procs.map(proc => stopProc(proc)))
    }
  })

  it('retries a scenario cleanly after a timeout', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const timeoutMs = 5_000
    const mocha = new Mocha({ reporter: class {}, timeout: timeoutMs })
    let attempts = 0
    let markFirstAttempt
    const firstAttempt = new Promise(resolve => { markFirstAttempt = resolve })
    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 1 })

    parallelIt('recovers on retry after timeout', () => {
      attempts++
      if (attempts === 1) {
        markFirstAttempt()
        return new Promise(() => {})
      }
      return Promise.resolve()
    }, { retries: 1 })

    try {
      const runDone = new Promise(resolve => mocha.run(resolve))
      await firstAttempt
      await clock.tickAsync(timeoutMs)

      const failures = await runDone
      assert.strictEqual(failures, 0)
      assert.strictEqual(attempts, 2)
      assert.strictEqual(clock.countTimers(), 0)
    } finally {
      clock.restore()
      mocha.dispose()
    }
  })

  posixIt('stops active and queued scenarios before after hooks when Mocha bails', async () => {
    for (const concurrency of [1, 2]) {
      const mocha = new Mocha({ reporter: class {}, bail: true })
      const started = []
      const procs = []
      const receivers = []
      let siblingReady
      const siblingStarted = new Promise(resolve => { siblingReady = resolve })
      let stateDuringAfter

      // Register afterAll before parallelIt to match useSandbox() hook order.
      mocha.suite.afterAll(() => {
        stateDuringAfter = {
          started: [...started],
          allPipesClosed: procs.every(proc => proc.stdout.destroyed),
          allExited: procs.every(proc => proc.exitCode !== null || proc.signalCode !== null),
          allReceiversStopped: receivers.every(receiver => !receiver.server.listening),
        }
      })

      const parallelIt = createParallelIt((name, fn) => {
        const test = new Mocha.Test(name, fn)
        mocha.suite.addTest(test)
        return test
      }, { concurrency, withReceiver: true })

      parallelIt('fails immediately', async () => {
        started.push('fails immediately')
        if (concurrency > 1) {
          await siblingStarted
        }
        throw new Error('bail trigger')
      })
      parallelIt('sibling scenario', async (receiver, run) => {
        started.push('sibling scenario')
        receivers.push(receiver)
        const proc = run('node -e "process.stdout.write(\'ready\'); setInterval(() => {}, 1000)"')
        procs.push(proc)
        await once(proc.stdout, 'data')
        siblingReady()
        await once(proc, 'exit')
      })
      parallelIt('queued scenario', async () => {
        started.push('queued scenario')
      })

      try {
        const failures = await new Promise(resolve => mocha.run(resolve))
        assert.strictEqual(failures, 1)
        assert.deepStrictEqual(
          stateDuringAfter.started,
          concurrency === 1 ? ['fails immediately'] : ['fails immediately', 'sibling scenario']
        )
        assert.strictEqual(stateDuringAfter.allPipesClosed, true)
        assert.strictEqual(stateDuringAfter.allExited, true)
        assert.strictEqual(stateDuringAfter.allReceiversStopped, true)
        assert.strictEqual(started.includes('queued scenario'), false)
      } finally {
        mocha.dispose()
        await Promise.allSettled(procs.map(proc => stopProc(proc)))
      }
    }
  })

  it('respects a nested suite bail(false) override under a bailing parent', async () => {
    const mocha = new Mocha({ reporter: class {}, bail: true })
    const childSuite = Mocha.Suite.create(mocha.suite, 'non-bailing child')
    childSuite.bail(false)
    const started = []
    const passed = []
    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      childSuite.addTest(test)
      return test
    }, { concurrency: 1 })

    parallelIt('fails in non-bailing child', async () => {
      started.push('fails in non-bailing child')
      throw new Error('child failure')
    })
    parallelIt('continues in non-bailing child', async () => {
      started.push('continues in non-bailing child')
    })

    try {
      const failures = await new Promise(resolve => {
        mocha.run(resolve).on('pass', test => passed.push(test.title))
      })
      assert.strictEqual(failures, 1)
      assert.deepStrictEqual(started, ['fails in non-bailing child', 'continues in non-bailing child'])
      assert.deepStrictEqual(passed, ['continues in non-bailing child'])
    } finally {
      mocha.dispose()
    }
  })

  it('does not launch queued scenarios while bail cleanup is pending', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const timeoutMs = 5_000
    const mocha = new Mocha({ reporter: class {}, bail: true, timeout: timeoutMs })
    const started = []
    let markFirstStarted
    let markSecondStarted
    let resolveSibling
    let resolveCleanup
    const firstStarted = new Promise(resolve => { markFirstStarted = resolve })
    const secondStarted = new Promise(resolve => { markSecondStarted = resolve })
    const siblingDone = new Promise(resolve => { resolveSibling = resolve })
    const cleanupDone = new Promise(resolve => { resolveCleanup = resolve })
    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 2 })

    parallelIt('times out with pending cleanup', (_signal, registerCleanup) => {
      started.push('times out with pending cleanup')
      registerCleanup(() => cleanupDone)
      markFirstStarted()
      return new Promise(() => {})
    })
    parallelIt('finishes during cleanup', async () => {
      started.push('finishes during cleanup')
      markSecondStarted()
      await siblingDone
    })
    parallelIt('queued after bail', async () => {
      started.push('queued after bail')
    })

    try {
      const runDone = new Promise(resolve => mocha.run(resolve))
      await Promise.all([firstStarted, secondStarted])
      await clock.tickAsync(timeoutMs)

      // Sibling finishes while the timed-out scenario's cleanup is still pending.
      resolveSibling()
      await new Promise(resolve => setImmediate(resolve))
      resolveCleanup()

      const failures = await runDone
      assert.strictEqual(failures, 1)
      assert.deepStrictEqual(started, ['times out with pending cleanup', 'finishes during cleanup'])
      assert.strictEqual(clock.countTimers(), 0)
    } finally {
      clock.restore()
      mocha.dispose()
    }
  })

  it('removes a timed-out queued retry from the scheduler queue', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const timeoutMs = 5_000
    const mocha = new Mocha({ reporter: class {}, timeout: timeoutMs })
    let retryAttempts = 0
    let markHolderStarted
    let markRetryEntered
    let releaseHolder
    const holderStarted = new Promise(resolve => { markHolderStarted = resolve })
    const retryEntered = new Promise(resolve => { markRetryEntered = resolve })
    const holderDone = new Promise(resolve => { releaseHolder = resolve })
    const passed = []

    // Yield past setImmediate in afterEach so the queued sibling acquires the sole
    // slot before Mocha starts the retry attempt, queuing the retry behind it.
    mocha.suite.afterEach(async function () {
      if (this.currentTest?.title === 'retried scenario' && retryAttempts === 1) {
        await new Promise(resolve => setImmediate(resolve))
      }
    })

    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, function () {
        const result = fn.call(this)
        if (this.test.title === 'retried scenario' && this.test.currentRetry() === 1) {
          markRetryEntered()
        }
        return result
      })
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 1 })

    parallelIt('retried scenario', async () => {
      retryAttempts++
      throw new Error(`attempt ${retryAttempts} failed`)
    }, { retries: 1 })
    const slotHolderTest = parallelIt('slot holder', async () => {
      markHolderStarted()
      await holderDone
    })
    slotHolderTest.timeout(timeoutMs * 2)

    let runDone
    try {
      runDone = new Promise(resolve => {
        mocha.run(resolve).on('pass', test => passed.push(test.title))
      })
      await Promise.all([holderStarted, retryEntered])
      assert.strictEqual(clock.countTimers(), 2)
      await clock.tickAsync(timeoutMs)
      assert.strictEqual(clock.countTimers(), 1)
      // Release the slot after the retry timed out; the cancelled retry must not start.
      releaseHolder()

      const failures = await runDone
      assert.strictEqual(failures, 1)
      assert.strictEqual(retryAttempts, 1)
      assert.deepStrictEqual(passed, ['slot holder'])
      assert.strictEqual(clock.countTimers(), 0)
    } finally {
      releaseHolder()
      clock.restore()
      if (runDone) await runDone
      mocha.dispose()
    }
  })

  it('leaves stateful global and sticky grep matching to Mocha', async () => {
    const titles = ['contains', 'contains again', 'other', 'contains last']
    for (const { pattern, invert } of [
      { pattern: /contains/g, invert: false },
      { pattern: /contains/g, invert: true },
      { pattern: /contains/y, invert: false },
    ]) {
      const baselineMocha = new Mocha({
        reporter: class {},
        grep: new RegExp(pattern.source, pattern.flags),
        invert,
      })
      const baselinePassed = []
      for (const title of titles) {
        baselineMocha.suite.addTest(new Mocha.Test(title, async () => {}))
      }

      const parallelMocha = new Mocha({
        reporter: class {},
        grep: new RegExp(pattern.source, pattern.flags),
        invert,
      })
      const started = []
      const parallelPassed = []
      const parallelIt = createParallelIt((name, fn) => {
        const test = new Mocha.Test(name, fn)
        parallelMocha.suite.addTest(test)
        return test
      }, { concurrency: 3 })
      for (const title of titles) {
        parallelIt(title, async () => { started.push(title) })
      }

      try {
        const baselineFailures = await new Promise(resolve => {
          baselineMocha.run(resolve).on('pass', test => baselinePassed.push(test.title))
        })
        const parallelFailures = await new Promise(resolve => {
          parallelMocha.run(resolve).on('pass', test => parallelPassed.push(test.title))
        })

        assert.strictEqual(baselineFailures, 0)
        assert.strictEqual(parallelFailures, 0)
        assert.deepStrictEqual(parallelPassed, baselinePassed)
        assert.deepStrictEqual(started, baselinePassed)
      } finally {
        baselineMocha.dispose()
        parallelMocha.dispose()
      }
    }
  })

  it('drains active and queued scenarios before earlier after hooks when Runner.abort() runs', async () => {
    for (const abortPoint of ['during-test', 'on-pass', 'after-each']) {
      const mocha = new Mocha({ reporter: class {} })
      const childSuite = Mocha.Suite.create(mocha.suite, `abort-${abortPoint}`)
      const events = []
      let siblingReady
      let siblingCleaned = false
      let thirdCleaned = false
      const siblingStarted = new Promise(resolve => { siblingReady = resolve })
      let runner

      // Register afterAll before parallelIt to match useSandbox() hook order.
      childSuite.afterAll(() => {
        events.push(`sandbox-after:siblingCleaned=${siblingCleaned}:thirdCleaned=${thirdCleaned}`)
      })

      const parallelIt = createParallelIt((name, fn) => {
        const test = new Mocha.Test(name, fn)
        childSuite.addTest(test)
        return test
      }, { concurrency: 2 })

      if (abortPoint === 'after-each') {
        // Parent afterEach runs after child suite's parallel afterEach, so this
        // verifies the prepended drain afterAll hook still precedes sandbox teardown.
        mocha.suite.afterEach(() => {
          runner.abort()
        })
      }

      parallelIt('passes first', async () => {
        events.push('start:passes first')
        await siblingStarted
        if (abortPoint === 'during-test') {
          runner.abort()
        }
      })
      parallelIt('prefetched sibling', (_signal, registerCleanup) => {
        events.push('start:prefetched sibling')
        registerCleanup(async () => {
          await new Promise(resolve => setImmediate(resolve))
          siblingCleaned = true
          events.push('cleanup:prefetched sibling')
        })
        siblingReady()
        return new Promise(() => {})
      })
      parallelIt('third scenario', (_signal, registerCleanup) => {
        events.push('start:third scenario')
        registerCleanup(async () => {
          await new Promise(resolve => setImmediate(resolve))
          thirdCleaned = true
          events.push('cleanup:third scenario')
        })
        return new Promise(() => {})
      })
      parallelIt('queued scenario', async () => {
        events.push('start:queued scenario')
      })

      try {
        const failures = await new Promise(resolve => {
          runner = mocha.run(resolve)
          if (abortPoint === 'on-pass') {
            runner.on('pass', () => runner.abort())
          }
        })

        assert.strictEqual(failures, 0)
        assert.strictEqual(siblingCleaned, true)
        assert.strictEqual(events.includes('start:queued scenario'), false)
        const expectedThirdCleaned = abortPoint !== 'during-test'
        if (abortPoint === 'during-test') {
          assert.strictEqual(events.includes('start:third scenario'), false)
        } else {
          assert.strictEqual(thirdCleaned, true)
        }
        const sandboxEvent = `sandbox-after:siblingCleaned=true:thirdCleaned=${expectedThirdCleaned}`
        assert.ok(
          events.indexOf('cleanup:prefetched sibling') < events.indexOf(sandboxEvent),
          `expected sibling cleanup before sandbox teardown, got: ${events.join(', ')}`
        )
        if (expectedThirdCleaned) {
          assert.ok(
            events.indexOf('cleanup:third scenario') < events.indexOf(sandboxEvent),
            `expected third scenario cleanup before sandbox teardown, got: ${events.join(', ')}`
          )
        }
      } finally {
        mocha.dispose()
      }
    }
  })

  it('surfaces cleanup failures in an afterAll hook even when a retry passes', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const timeoutMs = 5_000
    const mocha = new Mocha({ reporter: class {}, timeout: timeoutMs })
    let attempts = 0
    let sandboxAfterRan = false
    let markFirstStarted
    const firstStarted = new Promise(resolve => { markFirstStarted = resolve })
    const passedTitles = []
    const retryErrors = []
    const failedEvents = []

    mocha.suite.afterAll(() => {
      sandboxAfterRan = true
    })

    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 1 })

    parallelIt('times out with failing cleanup', (_signal, registerCleanup) => {
      attempts++
      if (attempts === 1) {
        registerCleanup(() => Promise.reject(new Error('descendant kept stdout open')))
        markFirstStarted()
        return new Promise(() => {})
      }
      return Promise.resolve()
    }, { retries: 1 })

    try {
      const runDone = new Promise(resolve => {
        mocha.run(resolve)
          .on('pass', test => passedTitles.push(test.title))
          .on('retry', (_test, err) => retryErrors.push(err.message))
          .on('fail', (runnable, err) => failedEvents.push({ title: runnable.title, message: err.message }))
      })

      await firstStarted
      await clock.tickAsync(timeoutMs)

      const failures = await runDone
      assert.strictEqual(failures, 1)
      assert.strictEqual(attempts, 2)
      assert.deepStrictEqual(passedTitles, ['times out with failing cleanup'])
      assert.deepStrictEqual(retryErrors, [`Timeout of ${timeoutMs}ms exceeded.`])
      assert.strictEqual(failedEvents.length, 1)
      assert.match(failedEvents[0].title, /after all/)
      assert.strictEqual(failedEvents[0].message, 'descendant kept stdout open')
      assert.strictEqual(sandboxAfterRan, true)
      assert.strictEqual(clock.countTimers(), 0)
    } finally {
      clock.restore()
      mocha.dispose()
    }
  })

  it('reports cleanup failures from drained background siblings after earlier after hooks run', async () => {
    const mocha = new Mocha({ reporter: class {} })
    const events = []
    const failedEvents = []
    let siblingReady
    const siblingStarted = new Promise(resolve => { siblingReady = resolve })
    let runner

    // Register afterAll before parallelIt to match useSandbox() hook order.
    mocha.suite.afterAll(() => {
      events.push('sandbox-after')
    })

    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 2 })

    parallelIt('passes first', async () => {
      await siblingStarted
    })
    parallelIt('aborted sibling with failing cleanup', (_signal, registerCleanup) => {
      registerCleanup(async () => {
        events.push('sibling-cleanup')
        throw new Error('sibling descendant kept pipes open')
      })
      siblingReady()
      return new Promise(() => {})
    })

    try {
      const failures = await new Promise(resolve => {
        runner = mocha.run(resolve)
        runner.on('pass', () => runner.abort())
        runner.on('fail', (runnable, err) => failedEvents.push({ title: runnable.title, message: err.message }))
      })

      assert.strictEqual(failures, 1)
      assert.deepStrictEqual(events, ['sibling-cleanup', 'sandbox-after'])
      assert.strictEqual(failedEvents.length, 1)
      assert.match(failedEvents[0].title, /after all/)
      assert.strictEqual(failedEvents[0].message, 'sibling descendant kept pipes open')
    } finally {
      mocha.dispose()
    }
  })

  it('skips Test Management disabled scenarios during prefetch while keeping attempt-to-fix eligible', async () => {
    const mocha = new Mocha({ reporter: class {} })
    const started = []
    const passed = []
    const skipped = []
    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 3 })

    parallelIt('normal scenario', async () => {
      started.push('normal scenario')
    })
    const disabledTest = parallelIt('disabled scenario', async () => {
      started.push('disabled scenario')
    })
    disabledTest._ddIsDisabled = true

    const attemptToFixTest = parallelIt('attempt to fix disabled scenario', async () => {
      started.push('attempt to fix disabled scenario')
    })
    attemptToFixTest._ddIsDisabled = true
    attemptToFixTest._ddIsAttemptToFix = true

    // Mirror Mocha Test Optimization, which marks disabled non-attempt-to-fix tests
    // pending only when the runner reaches them.
    mocha.suite.beforeEach(function () {
      if (this.currentTest?._ddIsDisabled && !this.currentTest?._ddIsAttemptToFix) {
        this.skip()
      }
    })

    try {
      const failures = await new Promise(resolve => {
        mocha.run(resolve)
          .on('pass', test => passed.push(test.title))
          .on('pending', test => skipped.push(test.title))
      })

      assert.strictEqual(failures, 0)
      assert.deepStrictEqual(started.sort(), ['attempt to fix disabled scenario', 'normal scenario'])
      assert.deepStrictEqual(passed, ['normal scenario', 'attempt to fix disabled scenario'])
      assert.deepStrictEqual(skipped, ['disabled scenario'])
    } finally {
      mocha.dispose()
    }
  })

  it('cancels pending intake assertions when Mocha bails on a prefetched scenario', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const mocha = new Mocha({ reporter: class {}, bail: true, timeout: 0 })
    let siblingReady
    const siblingWaiting = new Promise(resolve => { siblingReady = resolve })
    let onPayloadCalls = 0
    let siblingReceiver
    const unhandledRejections = []
    const onUnhandledRejection = (reason) => unhandledRejections.push(reason)
    process.on('unhandledRejection', onUnhandledRejection)

    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 2, withReceiver: true })

    parallelIt('fails immediately', async () => {
      await siblingWaiting
      throw new Error('bail trigger')
    })
    parallelIt('prefetched sibling waiting on intake', async (receiver) => {
      siblingReceiver = receiver
      const waitPromise = receiver.gatherPayloadsMaxTimeout(
        ({ url }) => url.endsWith('/api/v2/citestcycle'),
        () => { onPayloadCalls++ },
        60_000
      )
      siblingReady()
      await waitPromise
    })

    try {
      const failures = await new Promise(resolve => mocha.run(resolve))

      assert.strictEqual(failures, 1)
      assert.strictEqual(clock.countTimers(), 0)
      await clock.tickAsync(60_000)
      assert.strictEqual(onPayloadCalls, 0)
      await assert.rejects(
        siblingReceiver.gatherPayloadsMaxTimeout(null, () => { onPayloadCalls++ }, 60_000),
        /FakeCiVisIntake stopped/
      )
      assert.strictEqual(onPayloadCalls, 0)
      assert.strictEqual(clock.countTimers(), 0)
      assert.deepStrictEqual(unhandledRejections, [])
    } finally {
      process.off('unhandledRejection', onUnhandledRejection)
      clock.restore()
      mocha.dispose()
    }
  })

  it('cancels all pending FakeCiVisIntake waits without invoking callbacks on stop', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const intake = new FakeCiVisIntake()
    const fakeChild = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null })
    let callbackCalls = 0
    const unhandledRejections = []
    const onUnhandledRejection = (reason) => unhandledRejections.push(reason)
    process.on('unhandledRejection', onUnhandledRejection)

    try {
      const maxTimeoutWait = intake.gatherPayloadsMaxTimeout(null, () => { callbackCalls++ }, 60_000)
      const gatherWait = intake.gatherPayloads(null, 60_000)
      const payloadWait = intake.payloadReceived(null, 60_000)
      const assertPayloadWait = intake.assertPayloadReceived(() => { callbackCalls++ }, null, 60_000)
      const untilExitWait = intake.gatherPayloadsUntilChildExit(
        fakeChild,
        null,
        () => { callbackCalls++ },
        { hardTimeout: 60_000 }
      )
      // Also leave an unawaited assertPayloadReceived wait to verify cancellation
      // does not emit unhandledRejection on derived assertion promises.
      intake.assertPayloadReceived(() => { callbackCalls++ }, null, 60_000)

      assert.strictEqual(clock.countTimers(), 6)
      await intake.stop()
      assert.strictEqual(clock.countTimers(), 0)

      await Promise.all([
        assert.rejects(maxTimeoutWait, /FakeCiVisIntake stopped/),
        assert.rejects(gatherWait, /FakeCiVisIntake stopped/),
        assert.rejects(payloadWait, /FakeCiVisIntake stopped/),
        assert.rejects(assertPayloadWait, /FakeCiVisIntake stopped/),
        assert.rejects(untilExitWait, /FakeCiVisIntake stopped/),
      ])

      // Also verify an unawaited assertPayloadReceived after stop() does not emit unhandledRejection.
      intake.assertPayloadReceived(() => { callbackCalls++ }, null, 60_000)

      await clock.tickAsync(60_000)
      fakeChild.emit('exit', 0)
      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(callbackCalls, 0)
      assert.strictEqual(clock.countTimers(), 0)
      assert.strictEqual(intake.listenerCount('message'), 0)
      assert.deepStrictEqual(unhandledRejections, [])
    } finally {
      process.off('unhandledRejection', onUnhandledRejection)
      clock.restore()
    }
  })

  it('reruns a passed scenario for each Test Optimization retry clone with the same currentRetry', async () => {
    const mocha = new Mocha({ reporter: class {}, timeout: 0 })
    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 2 })

    let targetRuns = 0
    let siblingRuns = 0
    const results = []

    const targetTest = parallelIt('attempt to fix target', async () => {
      targetRuns++
      if (targetRuns === 2) {
        throw new Error('intermittent clone failure')
      }
    })
    parallelIt('sibling scenario', async () => {
      siblingRuns++
    })

    // Simulate Mocha Test Optimization (Attempt to Fix / EFD), which adds clones
    // with currentRetry() === 0 directly to suite.tests before the suite runs.
    for (let i = 0; i < 2; i++) {
      const clone = targetTest.clone()
      clone.retries(0)
      mocha.suite.addTest(clone)
    }

    try {
      const failures = await new Promise(resolve => {
        const runner = mocha.run(resolve)
        runner.on('pass', test => results.push({ title: test.title, state: 'pass' }))
        runner.on('fail', (test, err) => results.push({ title: test.title, state: 'fail', message: err.message }))
      })

      assert.strictEqual(targetRuns, 3)
      assert.strictEqual(siblingRuns, 1)
      assert.strictEqual(failures, 1)
      assert.deepStrictEqual(results, [
        { title: 'attempt to fix target', state: 'pass' },
        { title: 'sibling scenario', state: 'pass' },
        { title: 'attempt to fix target', state: 'fail', message: 'intermittent clone failure' },
        { title: 'attempt to fix target', state: 'pass' },
      ])
    } finally {
      mocha.dispose()
    }
  })

  it('drains registered run.onCleanup teardowns before releasing a timed-out scenario slot', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const timeoutMs = 5_000
    const mocha = new Mocha({ reporter: class {}, timeout: timeoutMs })
    const events = []
    let markScenarioReady
    const scenarioReady = new Promise(resolve => { markScenarioReady = resolve })
    let markCleanupStarted
    const cleanupStarted = new Promise(resolve => { markCleanupStarted = resolve })
    let releaseCleanup
    const allowCleanupFinish = new Promise(resolve => { releaseCleanup = resolve })
    let savedRun

    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 1, withReceiver: true })

    parallelIt('hung scenario with fixture cleanup', async (_receiver, run) => {
      savedRun = run
      run.onCleanup(async () => {
        events.push('fixture-cleanup-start')
        markCleanupStarted()
        await allowCleanupFinish
        events.push('fixture-cleanup-end')
      })
      markScenarioReady()
      await new Promise(() => {})
    })

    parallelIt('queued scenario after fixture cleanup', async () => {
      events.push('queued-scenario-start')
    })

    mocha.suite.afterAll('suite teardown', () => {
      events.push('suite-after-all')
    })

    try {
      const runDone = new Promise(resolve => mocha.run(resolve))
      await scenarioReady
      await clock.tickAsync(timeoutMs)
      await cleanupStarted
      await new Promise(resolve => setImmediate(resolve))

      assert.deepStrictEqual(events, ['fixture-cleanup-start'])

      releaseCleanup()
      const failures = await runDone

      assert.strictEqual(failures, 1)
      assert.deepStrictEqual(events, [
        'fixture-cleanup-start',
        'fixture-cleanup-end',
        'queued-scenario-start',
        'suite-after-all',
      ])

      // Late cleanup registered after teardown already completed still runs immediately.
      let lateCleanupRan = false
      savedRun.onCleanup(() => { lateCleanupRan = true })
      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(lateCleanupRan, true)
    } finally {
      releaseCleanup()
      clock.restore()
      mocha.dispose()
    }
  })

  it('pauses queued scenarios after a prefetched failure under bail', async () => {
    const mocha = new Mocha({ reporter: class {}, bail: true, timeout: 0 })
    const started = []
    let releaseFirst
    const firstDone = new Promise(resolve => { releaseFirst = resolve })
    let markSecondFailed
    const secondFailed = new Promise(resolve => { markSecondFailed = resolve })

    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 2 })

    parallelIt('first scenario', async () => {
      started.push('first')
      await firstDone
    })
    parallelIt('prefetched failing scenario', async () => {
      started.push('second')
      markSecondFailed()
      throw new Error('prefetched failure')
    })
    parallelIt('queued third scenario', async () => {
      started.push('third')
    })

    try {
      const runDone = new Promise(resolve => mocha.run(resolve))
      await secondFailed
      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))

      assert.deepStrictEqual(started, ['first', 'second'])

      releaseFirst()
      const failures = await runDone

      assert.strictEqual(failures, 1)
      assert.deepStrictEqual(started, ['first', 'second'])
    } finally {
      releaseFirst()
      mocha.dispose()
    }
  })

  it('resumes queued scenarios under bail when a prefetched failure passes on retry', async () => {
    const mocha = new Mocha({ reporter: class {}, bail: true, retries: 1, timeout: 0 })
    const started = []
    let secondAttempts = 0
    let releaseFirst
    const firstDone = new Promise(resolve => { releaseFirst = resolve })
    let markSecondFailed
    const secondFailed = new Promise(resolve => { markSecondFailed = resolve })

    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 2 })

    parallelIt('first scenario', async () => {
      started.push('first')
      await firstDone
    })
    parallelIt('flaky prefetched scenario', async () => {
      secondAttempts++
      started.push(`second:${secondAttempts}`)
      if (secondAttempts === 1) {
        markSecondFailed()
        throw new Error('transient prefetched failure')
      }
    })
    parallelIt('queued third scenario', async () => {
      started.push('third')
    })

    try {
      const runDone = new Promise(resolve => mocha.run(resolve))
      await secondFailed
      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))

      assert.deepStrictEqual(started, ['first', 'second:1'])

      releaseFirst()
      const failures = await runDone

      assert.strictEqual(failures, 0)
      assert.deepStrictEqual(started, ['first', 'second:1', 'second:2', 'third'])
    } finally {
      releaseFirst()
      mocha.dispose()
    }
  })

  it('resumes queued scenarios under bail when Mocha skips a failed prefetched scenario', async () => {
    const mocha = new Mocha({ reporter: class {}, bail: true, timeout: 0 })
    const started = []
    let releaseFirst
    const firstDone = new Promise(resolve => { releaseFirst = resolve })
    let markSecondFailed
    const secondFailed = new Promise(resolve => { markSecondFailed = resolve })

    mocha.suite.beforeEach('skip second', function () {
      if (this.currentTest?.title === 'skipped prefetched failure') {
        this.skip()
      }
    })

    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 2 })

    parallelIt('first scenario', async () => {
      started.push('first')
      await firstDone
    })
    parallelIt('skipped prefetched failure', async () => {
      started.push('second')
      markSecondFailed()
      throw new Error('skipped before observation')
    })
    parallelIt('queued third scenario', async () => {
      started.push('third')
    })

    try {
      const runDone = new Promise(resolve => mocha.run(resolve))
      await secondFailed
      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))

      assert.deepStrictEqual(started, ['first', 'second'])

      releaseFirst()
      const failures = await runDone

      assert.strictEqual(failures, 0)
      assert.deepStrictEqual(started, ['first', 'second', 'third'])
    } finally {
      releaseFirst()
      mocha.dispose()
    }
  })

  it('lets the selected first scenario finish without launching siblings on graceful Runner.abort()', async () => {
    const mocha = new Mocha({ reporter: class {}, timeout: 0 })
    const started = []
    const passed = []

    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 2 })

    parallelIt('selected before abort', async () => {
      started.push('first')
    })
    parallelIt('speculative sibling', async () => {
      started.push('second')
    })

    try {
      const failures = await new Promise(resolve => {
        const runner = mocha.run(resolve)
        runner.on('test', () => runner.abort())
        runner.on('pass', test => passed.push(test.title))
      })

      assert.strictEqual(failures, 0)
      assert.deepStrictEqual(started, ['first'])
      assert.deepStrictEqual(passed, ['selected before abort'])
    } finally {
      mocha.dispose()
    }
  })

  it('lets a queued selected scenario finish when Runner.abort() runs in beforeEach', async () => {
    const mocha = new Mocha({ reporter: class {}, bail: true, timeout: 0 })
    const started = []
    const passed = []
    let runner
    let releaseFirst
    const firstDone = new Promise(resolve => { releaseFirst = resolve })
    let markSecondFailed
    const secondFailed = new Promise(resolve => { markSecondFailed = resolve })

    mocha.suite.beforeEach('skip failed second and abort on queued third', function () {
      if (this.currentTest?.title === 'skipped prefetched failure') {
        this.skip()
      } else if (this.currentTest?.title === 'queued selected scenario') {
        runner.abort()
      }
    })

    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 2 })

    parallelIt('first scenario', async () => {
      started.push('first')
      await firstDone
    })
    parallelIt('skipped prefetched failure', async () => {
      started.push('second')
      markSecondFailed()
      throw new Error('skipped before observation')
    })
    parallelIt('queued selected scenario', async () => {
      started.push('third')
    })
    parallelIt('later speculative scenario', async () => {
      started.push('fourth')
    })

    try {
      const runDone = new Promise(resolve => {
        runner = mocha.run(resolve)
        runner.on('pass', test => passed.push(test.title))
      })

      await secondFailed
      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))

      assert.deepStrictEqual(started, ['first', 'second'])

      releaseFirst()
      const failures = await runDone

      assert.strictEqual(failures, 0)
      assert.deepStrictEqual(started, ['first', 'second', 'third'])
      assert.deepStrictEqual(passed, ['first scenario', 'queued selected scenario'])
    } finally {
      releaseFirst()
      mocha.dispose()
    }
  })

  it('lets an unscheduled selected scenario finish when Runner.abort() runs in beforeEach', async () => {
    const mocha = new Mocha({ reporter: class {}, grep: /.*/g, timeout: 0 })
    const started = []
    const passed = []
    let runner

    mocha.suite.beforeEach('abort when second scenario is selected', function () {
      if (this.currentTest?.title === 'scenario 2') {
        runner.abort()
      }
    })

    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 2 })

    parallelIt('scenario 1', async () => {
      started.push('first')
    })
    parallelIt('scenario 2', async () => {
      started.push('second')
    })
    parallelIt('scenario 3', async () => {
      started.push('third')
    })

    try {
      const failures = await new Promise(resolve => {
        runner = mocha.run(resolve)
        runner.on('pass', test => passed.push(test.title))
      })

      assert.strictEqual(failures, 0)
      assert.deepStrictEqual(started, ['first', 'second'])
      assert.deepStrictEqual(passed, ['scenario 1', 'scenario 2'])
    } finally {
      mocha.dispose()
    }
  })

  it('lets a selected retry finish when Runner.abort() runs in beforeEach', async () => {
    const mocha = new Mocha({ reporter: class {}, timeout: 0 })
    const passed = []
    let attempts = 0
    let runner

    mocha.suite.beforeEach('abort when retry is selected', function () {
      if (this.currentTest?.currentRetry() === 1) {
        runner.abort()
      }
    })

    const parallelIt = createParallelIt((name, fn) => {
      const test = new Mocha.Test(name, fn)
      mocha.suite.addTest(test)
      return test
    }, { concurrency: 1 })

    parallelIt('retried selected scenario', async () => {
      attempts++
      if (attempts === 1) {
        throw new Error('first attempt failed')
      }
    }, { retries: 1 })

    try {
      const failures = await new Promise(resolve => {
        runner = mocha.run(resolve)
        runner.on('pass', test => passed.push(test.title))
      })

      assert.strictEqual(failures, 0)
      assert.strictEqual(attempts, 2)
      assert.deepStrictEqual(passed, ['retried selected scenario'])
    } finally {
      mocha.dispose()
    }
  })

  it('honors beforeEach timeout raises and disables for running prefetched scenarios', async () => {
    for (const overrideTimeoutMs of [20_000, 0]) {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const baseTimeoutMs = 5_000
      const mocha = new Mocha({ reporter: class {}, timeout: baseTimeoutMs })
      const passed = []
      let markSecondEntered
      let releaseSecond
      const secondEntered = new Promise(resolve => { markSecondEntered = resolve })
      const secondDone = new Promise(resolve => { releaseSecond = resolve })

      mocha.suite.beforeEach('override timeout on prefetched second', function () {
        if (this.currentTest?.title === 'prefetched running scenario') {
          this.currentTest.timeout(overrideTimeoutMs)
        }
      })

      const parallelIt = createParallelIt((name, fn) => {
        const test = new Mocha.Test(name, function () {
          const result = fn.call(this)
          if (this.test.title === 'prefetched running scenario') {
            markSecondEntered()
          }
          return result
        })
        mocha.suite.addTest(test)
        return test
      }, { concurrency: 2 })

      parallelIt('fast first scenario', async () => {})
      parallelIt('prefetched running scenario', async () => {
        await secondDone
      })

      try {
        const runDone = new Promise(resolve => {
          mocha.run(resolve).on('pass', test => passed.push(test.title))
        })

        await secondEntered
        if (overrideTimeoutMs === 0) {
          assert.strictEqual(clock.countTimers(), 0)
        }

        await clock.tickAsync(baseTimeoutMs * 2)
        releaseSecond()

        const failures = await runDone
        assert.strictEqual(failures, 0)
        assert.deepStrictEqual(passed, ['fast first scenario', 'prefetched running scenario'])
        assert.strictEqual(clock.countTimers(), 0)
      } finally {
        releaseSecond()
        clock.restore()
        mocha.dispose()
      }
    }
  })

  it('honors beforeEach timeout reductions for running prefetched scenarios', async () => {
    for (const baseTimeoutMs of [20_000, 0]) {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const reducedTimeoutMs = 2_000
      const mocha = new Mocha({ reporter: class {}, timeout: baseTimeoutMs })
      const failedMessages = []
      let markSecondEntered
      const secondEntered = new Promise(resolve => { markSecondEntered = resolve })

      mocha.suite.beforeEach('reduce timeout on prefetched second', function () {
        if (this.currentTest?.title === 'prefetched hanging scenario') {
          this.currentTest.timeout(reducedTimeoutMs)
        }
      })

      const parallelIt = createParallelIt((name, fn) => {
        const test = new Mocha.Test(name, function () {
          const result = fn.call(this)
          if (this.test.title === 'prefetched hanging scenario') {
            markSecondEntered()
          }
          return result
        })
        mocha.suite.addTest(test)
        return test
      }, { concurrency: 2 })

      parallelIt('fast first scenario', async () => {})
      parallelIt('prefetched hanging scenario', () => new Promise(() => {}))

      try {
        const runDone = new Promise(resolve => {
          mocha.run(resolve).on('fail', (_test, err) => failedMessages.push(err.message))
        })

        await secondEntered
        assert.strictEqual(clock.countTimers(), 1)

        await clock.tickAsync(reducedTimeoutMs)
        const failures = await runDone

        assert.strictEqual(failures, 1)
        assert.deepStrictEqual(failedMessages, [`Timeout of ${reducedTimeoutMs}ms exceeded.`])
        assert.strictEqual(clock.countTimers(), 0)
      } finally {
        clock.restore()
        mocha.dispose()
      }
    }
  })

  it('honors beforeEach timeout overrides for queued prefetched scenarios', async () => {
    for (const overrideTimeoutMs of [20_000, 0]) {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const baseTimeoutMs = 5_000
      const mocha = new Mocha({ reporter: class {}, bail: true, timeout: baseTimeoutMs })
      const passed = []
      let releaseFirst
      let markSecondFailed
      let markThirdStarted
      let releaseThird
      const firstDone = new Promise(resolve => { releaseFirst = resolve })
      const secondFailed = new Promise(resolve => { markSecondFailed = resolve })
      const thirdStarted = new Promise(resolve => { markThirdStarted = resolve })
      const thirdDone = new Promise(resolve => { releaseThird = resolve })

      mocha.suite.beforeEach('skip failed second and raise third timeout', function () {
        if (this.currentTest?.title === 'skipped prefetched failure') {
          this.skip()
        } else if (this.currentTest?.title === 'queued third scenario') {
          this.currentTest.timeout(overrideTimeoutMs)
        }
      })

      const parallelIt = createParallelIt((name, fn) => {
        const test = new Mocha.Test(name, fn)
        mocha.suite.addTest(test)
        return test
      }, { concurrency: 2 })

      parallelIt('first scenario', async () => {
        await firstDone
      })
      parallelIt('skipped prefetched failure', async () => {
        markSecondFailed()
        throw new Error('skipped before observation')
      })
      parallelIt('queued third scenario', async () => {
        markThirdStarted()
        await thirdDone
      })

      try {
        const runDone = new Promise(resolve => {
          mocha.run(resolve).on('pass', test => passed.push(test.title))
        })

        await secondFailed
        await new Promise(resolve => setImmediate(resolve))
        releaseFirst()
        await thirdStarted

        if (overrideTimeoutMs === 0) {
          assert.strictEqual(clock.countTimers(), 0)
        }

        await clock.tickAsync(baseTimeoutMs * 2)
        releaseThird()

        const failures = await runDone
        assert.strictEqual(failures, 0)
        assert.deepStrictEqual(passed, ['first scenario', 'queued third scenario'])
        assert.strictEqual(clock.countTimers(), 0)
      } finally {
        releaseFirst()
        releaseThird()
        clock.restore()
        mocha.dispose()
      }
    }
  })

  it('restarts a prefetched scenario that hit a stale timeout before beforeEach raised or disabled it', async () => {
    for (const overrideTimeoutMs of [20_000, 0]) {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const baseTimeoutMs = 5_000
      const mocha = new Mocha({ reporter: class {}, bail: true, timeout: baseTimeoutMs })
      const passed = []
      let secondAttempts = 0
      let releaseFirst
      let markSecondAttempt1Ready
      let markSecondAttempt2Started
      let releaseSecondAttempt2
      let releaseCleanup
      let markCleanupStarted
      const firstDone = new Promise(resolve => { releaseFirst = resolve })
      const secondAttempt1Ready = new Promise(resolve => { markSecondAttempt1Ready = resolve })
      const secondAttempt2Started = new Promise(resolve => { markSecondAttempt2Started = resolve })
      const secondAttempt2Done = new Promise(resolve => { releaseSecondAttempt2 = resolve })
      const cleanupStarted = new Promise(resolve => { markCleanupStarted = resolve })
      const cleanupDone = new Promise(resolve => { releaseCleanup = resolve })

      mocha.suite.beforeEach('expand timeout on prefetched second', function () {
        if (this.currentTest?.title === 'prefetched timed-out scenario') {
          this.currentTest.timeout(overrideTimeoutMs)
        }
      })

      const parallelIt = createParallelIt((name, fn) => {
        const test = new Mocha.Test(name, fn)
        mocha.suite.addTest(test)
        return test
      }, { concurrency: 2 })

      const firstTest = parallelIt('first scenario', async () => {
        await firstDone
      })
      firstTest.timeout(baseTimeoutMs * 3)

      parallelIt('prefetched timed-out scenario', async (_signal, registerCleanup) => {
        secondAttempts++
        if (secondAttempts === 1) {
          registerCleanup(async () => {
            markCleanupStarted()
            await cleanupDone
          })
          markSecondAttempt1Ready()
          return new Promise(() => {})
        }
        markSecondAttempt2Started()
        await secondAttempt2Done
      })

      try {
        const runDone = new Promise(resolve => {
          mocha.run(resolve).on('pass', test => passed.push(test.title))
        })

        // Trigger the stale prefetched timeout while first is still running and cleanup is pending.
        await secondAttempt1Ready
        await clock.tickAsync(baseTimeoutMs)
        await cleanupStarted

        // Finish first while second's stale-timeout cleanup is still in flight, then finish cleanup.
        releaseFirst()
        await new Promise(resolve => setImmediate(resolve))
        releaseCleanup()

        await secondAttempt2Started
        if (overrideTimeoutMs === 0) {
          assert.strictEqual(clock.countTimers(), 0)
        }

        await clock.tickAsync(baseTimeoutMs * 2)
        releaseSecondAttempt2()

        const failures = await runDone
        assert.strictEqual(failures, 0)
        assert.strictEqual(secondAttempts, 2)
        assert.deepStrictEqual(passed, ['first scenario', 'prefetched timed-out scenario'])
        assert.strictEqual(clock.countTimers(), 0)
      } finally {
        releaseFirst()
        releaseCleanup()
        releaseSecondAttempt2()
        clock.restore()
        mocha.dispose()
      }
    }
  })
})
