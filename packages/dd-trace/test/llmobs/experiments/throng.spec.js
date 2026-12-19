'use strict'

const assert = require('node:assert/strict')
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { Writable } = require('node:stream')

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
        execFile (binary, args, options, callback) {
          const call = { binary, args, options, stdin: '' }
          calls.push(call)
          return {
            stdin: new Writable({
              write (chunk, encoding, done) {
                call.stdin += chunk
                done()
              },
              final (done) {
                done()
                if (result instanceof Error) return callback(result)
                if (binary === 'mise') return callback(undefined, join(repo, 'throng'))
                callback(undefined, 'intermediate event\n' + JSON.stringify(result) + '\n')
              },
            }),
          }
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

  it('validates operator settings before execution', () => {
    const options = { model: 'ollama/local', repo }
    assert.throws(() => createTask({ ...options, install: 'false' }), TypeError)
    assert.throws(() => createTask({ ...options, repo: '.' }), TypeError)
    assert.throws(() => createTask({ ...options, model: '--yes' }), TypeError)
    assert.throws(() => createTask({ ...options, timeout: 0 }), TypeError)
  })
})
