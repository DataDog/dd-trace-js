'use strict'

const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { EventEmitter, once } = require('node:events')
const { existsSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { createServer } = require('node:net')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { PassThrough, Writable } = require('node:stream')
const { setTimeout: delay } = require('node:timers/promises')

const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')

const { createExperiments } = require('../../../src/llmobs/experiments')

describe('Throng experiment task', () => {
  let repo
  let createTask
  let calls
  let result

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'dd-throng-'))
    calls = []
    result = { type: 'result', exit_code: 0, outcome: { text: 'inspect migrations' } }
    createTask = proxyquire('../../../src/llmobs/experiments/throng', {
      'node:child_process': {
        spawn (executable, argv, options) {
          const [binary, ...args] = executable === process.execPath ? argv.slice(1) : [executable, ...argv]
          const call = { binary, args, options, stdin: '' }
          calls.push(call)
          const child = new EventEmitter()
          child.stdout = new PassThrough()
          child.stdin = new Writable({
            write (chunk, encoding, done) {
              call.stdin += chunk
              done()
            },
            final (done) {
              done()
              if (result instanceof Error) return child.emit('error', result)
              const output = binary === 'mise' ? join(repo, 'throng') : 'intermediate event\n' + JSON.stringify(result)
              child.stdout.end(output)
              if (options.detached) {
                child.emit('message', 'complete')
                child.emit('close', null, 'SIGKILL')
              } else {
                child.emit('close', 0)
              }
            },
          })
          return child
        },
      },
    })
  })

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true })
  })

  it('accepts only the input as a prompt and never exposes raw progress', async () => {
    const task = createTask({ repo, model: 'ollama/local' })
    const input = '--yes\nreview this & that'
    assert.equal(await task(input, { install: true }, { repo: '..' }), 'inspect migrations')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].binary, 'throng')
    assert.equal(calls[0].options.cwd, repo)
    assert.deepEqual(calls[0].args, ['--repo', '.', '--mode', 'plan', '--model', 'ollama/local', '--json', '-p', '-'])
    assert.equal(calls[0].stdin, input)
  })

  it('only installs the pinned release when explicitly enabled and invoked', async () => {
    const task = createTask({ repo, model: 'ollama/local', install: true })
    assert.equal(calls.length, 0)
    await task('review')
    assert.deepEqual(calls.map(call => call.binary), ['mise', 'mise', join(repo, 'throng')])
    assert.deepEqual(calls[0].args, ['--no-config', 'install', 'aqua:Mattbusel/throng@0.5.20'])
    assert.deepEqual(calls[1].args, ['--no-config', 'which', '--tool', 'aqua:Mattbusel/throng@0.5.20', 'throng'])
  })

  it('does not start a process on invalid inputs or repository overrides', async () => {
    const experiments = createExperiments({ llmobs: { DD_LLMOBS_ENABLED: false } })
    const task = experiments.createThrongTask({ repo, model: 'ollama/local', install: true })
    await assert.rejects(task({ input: 'review' }), TypeError)
    writeFileSync(join(repo, '.mcp.json'), '{}')
    await assert.rejects(task('review'), /repository MCP/)
  })

  it('rejects partial output, failed turns and process diagnostics', async () => {
    const task = createTask({ repo, model: 'ollama/local' })
    result.outcome.stopped = 'budget'
    await assert.rejects(task('review'), /did not finish/)
    result = { type: 'session.turn' }
    await assert.rejects(task('review'), /did not finish/)
    result = new Error('sensitive stderr')
    await assert.rejects(task('review'), { message: 'Throng task process failed or timed out' })
  })

  function localTaskFactory () {
    return proxyquire('../../../src/llmobs/experiments/throng', {
      'node:child_process': {
        spawn (binary, args, options) {
          return spawn(binary, args, { ...options, env: { ...options.env, PATH: repo + ':/usr/bin:/bin' } })
        },
      },
    })
  }

  it('returns the complete plan and stops helpers with redirected output on POSIX', async function () {
    if (process.platform === 'win32') this.skip()
    this.timeout(10000)
    const text = 'x'.repeat(512 * 1024)
    writeFileSync(join(repo, 'throng'), `#!${process.execPath}
const { spawn } = require('node:child_process')
process.stdin.resume()
process.stdin.once('end', () => {
  const source = 'require("node:net").connect("ready.sock", () => process.send("ready"))'
  const helper = spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  helper.once('message', () => {
    helper.disconnect()
    helper.unref()
    console.log(JSON.stringify({ type: 'result', exit_code: 0, outcome: { text: 'x'.repeat(512 * 1024) } }))
  })
})
`, { mode: 0o700 })
    const server = createServer()
    server.listen(join(repo, 'ready.sock'))
    await once(server, 'listening')
    const closed = once(server, 'connection').then(async ([socket]) => {
      socket.resume()
      socket.setTimeout(2000, () => socket.destroy(new Error('Helper survived completed plan')))
      await once(socket, 'close')
    })
    try {
      const factory = localTaskFactory()
      const task = factory({ repo, model: 'ollama/local', timeoutMs: 5000 })
      const [plan] = await Promise.all([task('review'), closed])
      assert.equal(plan.length, text.length)
      assert.equal(plan, text)
    } finally {
      server.close()
    }
  })

  it('stops a tool holding stdout open after the CLI exits on POSIX', async function () {
    if (process.platform === 'win32') this.skip()
    this.timeout(5000)
    writeFileSync(join(repo, 'throng'), '#!/bin/sh\nread -r prompt; touch ready; (sleep 1; touch survived) &\n', {
      mode: 0o700,
    })
    const factory = localTaskFactory()
    const task = factory({ repo, model: 'ollama/local', timeoutMs: 300 })
    await assert.rejects(task('plan'), /timed out/)
    await delay(1100)
    assert.ok(existsSync(join(repo, 'ready')))
    assert.ok(!existsSync(join(repo, 'survived')))
  })

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGKILL', 'handled SIGINT']) {
    it(`stops both process groups on parent exit (${signal})`, async function () {
      if (process.platform === 'win32') this.skip()
      this.timeout(10000)
      // A descendant holds stdout and a test socket open after the CLI exits.
      writeFileSync(join(repo, 'throng'), `#!/bin/sh
read -r prompt
"${process.execPath}" -e 'require("node:net").connect("ready.sock")' &
`, { mode: 0o700 })
      const server = createServer()
      server.listen(join(repo, 'ready.sock'))
      await once(server, 'listening')
      const host = spawn(process.execPath, ['-e', `
        const plan = require(process.argv[1])({ repo: process.cwd(), model: 'local', timeoutMs: 5000 })
        if (process.argv[2] === 'handled SIGINT') process.prependOnceListener('SIGINT', () => process.exit(12))
        Promise.all([plan('first'), plan('second')]).catch(() => process.exit(1))
      `, require.resolve('../../../src/llmobs/experiments/throng'), signal], {
        cwd: repo,
        env: { PATH: repo },
        stdio: 'ignore',
      })
      const sockets = []
      const closed = new Promise((resolve, reject) => {
        host.once('exit', () => {
          if (sockets.length !== 2) reject(new Error('Tools failed to start'))
        })
        server.on('connection', socket => {
          sockets.push(socket)
          socket.resume()
          socket.setTimeout(4000, () => reject(new Error('Tool survived parent exit')))
          if (sockets.length === 2) {
            const done = Promise.all(sockets.map(stream => once(stream, 'close')))
            host.kill(signal === 'handled SIGINT' ? 'SIGINT' : signal)
            done.then(resolve, reject)
          }
        })
      })
      try {
        const [status] = await Promise.all([once(host, 'exit'), closed])
        assert.deepEqual(status, signal === 'handled SIGINT' ? [12, null] : [null, signal])
      } finally {
        server.close()
        for (const socket of sockets) socket.destroy()
      }
    })
  }

  it('validates operator settings before execution', () => {
    const options = { model: 'ollama/local', repo }
    assert.throws(() => createTask({ ...options, install: 'false' }), TypeError)
    assert.throws(() => createTask({ ...options, repo: '.' }), TypeError)
    assert.throws(() => createTask({ ...options, model: '--yes' }), TypeError)
    assert.throws(() => createTask({ ...options, timeoutMs: 0 }), TypeError)
  })
})
