'use strict'

const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const repoRoot = path.resolve(__dirname, '..')
const parallelScript = path.join(repoRoot, 'scripts', 'mocha-parallel-files.js')
const fixturesDir = path.join(__dirname, 'mocha-parallel-files-fixtures')
const junitFile = path.join(repoRoot, `node-${process.versions.node}-junit.xml`)

/**
 * @typedef {{
 *   stdout: string,
 *   stderr: string,
 *   code: number|null,
 *   signal: keyof import('node:os').SignalConstants|null
 * }} ChildResult
 *
 * @typedef {{
 *   killSignal?: keyof import('node:os').SignalConstants,
 *   killOnFirstStdout?: boolean,
 *   env?: Record<string, string|undefined>,
 *   timeoutMs?: number
 * }} RunOpts
 */

/**
 * @param {string[]} args
 * @param {RunOpts} [opts]
 * @returns {Promise<ChildResult>}
 */
function runParallel (args, opts = {}) {
  return new Promise((resolve, reject) => {
    // Drop CI from the inherited env; otherwise mocha-parallel-files writes a
    // junit file under the repo root for every spawn here.
    const env = { ...process.env, CI: '', ...opts.env }
    const child = spawn(process.execPath, [parallelScript, ...args], { cwd: repoRoot, env })
    let stdout = ''
    let stderr = ''
    let killed = false
    const fireKill = () => {
      if (killed || !opts.killSignal) return
      killed = true
      child.kill(opts.killSignal)
    }

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      // The first stdout chunk proves the parent has finished its bootstrap,
      // registered SIGINT/SIGTERM handlers, and is forwarding output from a
      // running child. Sending the signal earlier races the handler setup,
      // which on slow CI lets the default signal terminate the parent before
      // it can pin its exit code.
      if (opts.killOnFirstStdout) fireKill()
    })
    child.stderr.on('data', (chunk) => { stderr += chunk })

    const timeoutMs = opts.timeoutMs ?? 20_000
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`mocha-parallel-files did not exit within ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref()

    child.once('error', reject)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ stdout, stderr, code, signal })
    })
  })
}

describe('mocha-parallel-files script', function () {
  this.timeout(30_000)

  it('records child stats even when the child sends an unrelated IPC payload first', async () => {
    const fixture = path.join(fixturesDir, 'extra-ipc-message.js')
    const { stdout, code, signal } = await runParallel(['--', fixture])

    assert.strictEqual(code, 0)
    assert.strictEqual(signal, null)
    assert.match(stdout, /Total:\s+1\b/)
    assert.match(stdout, /Passed:\s+1\b/)
    assert.match(stdout, /Failed:\s+0\b/)
  })

  it('stamps the originating GitHub job metadata into the merged xunit report', async () => {
    const fixture = path.join(fixturesDir, 'extra-ipc-message.js')
    try {
      const { code } = await runParallel(['--', fixture], {
        env: {
          CI: 'true',
          DD_GITHUB_JOB_NAME: 'trace-core ("smoke" & node-22)',
          GITHUB_ACTIONS: 'true',
          GITHUB_JOB: 'trace-core',
          GITHUB_REPOSITORY: 'DataDog/dd-trace-js',
          GITHUB_RUN_ATTEMPT: '2',
          GITHUB_RUN_ID: '123',
          GITHUB_RUN_NUMBER: '456',
          GITHUB_SERVER_URL: 'https://github.com',
          GITHUB_WORKFLOW: 'Core & "smoke"',
          JOB_CHECK_RUN_ID: '987654321',
        },
      })

      assert.strictEqual(code, 0)
      const xml = fs.readFileSync(junitFile, 'utf8')
      assert.match(xml, new RegExp(`<property name="node_version" value="${process.versions.node}"/>`))
      assert.match(xml, /<property name="ci\.pipeline\.name" value="Core &amp; &quot;smoke&quot;"\/>/)
      assert.match(xml, /<property name="ci\.pipeline\.id" value="123"\/>/)
      assert.match(xml, /<property name="ci\.pipeline\.number" value="456"\/>/)
      assert.match(
        xml,
        /<property name="ci\.pipeline\.url" value="https:\/\/github\.com\/DataDog\/dd-trace-js\/actions\/runs\/123\/attempts\/2"\/>/
      )
      assert.match(xml, /<property name="ci\.job\.name" value="trace-core"\/>/)
      assert.match(xml, /<property name="GITHUB_RUN_ATTEMPT" value="2"\/>/)
      assert.match(xml, /<property name="JOB_CHECK_RUN_ID" value="987654321"\/>/)
      assert.match(
        xml,
        /<property name="DD_GITHUB_JOB_NAME" value="trace-core \(&quot;smoke&quot; &amp; node-22\)"\/>/
      )
    } finally {
      fs.rmSync(junitFile, { force: true })
      fs.rmSync(path.join(repoRoot, '.junit-tmp'), { force: true, recursive: true })
    }
  })

  it('omits the run attempt and job id from the merged xunit report when unset', async () => {
    const fixture = path.join(fixturesDir, 'extra-ipc-message.js')
    try {
      const { code } = await runParallel(['--', fixture], {
        env: {
          CI: 'true',
          DD_GITHUB_JOB_NAME: '',
          GITHUB_ACTION: '',
          GITHUB_ACTIONS: '',
          GITHUB_JOB: 'trace-core',
          GITHUB_REPOSITORY: 'DataDog/dd-trace-js',
          GITHUB_RUN_ATTEMPT: undefined,
          GITHUB_RUN_ID: '123',
          GITHUB_SERVER_URL: 'https://github.com',
          GITHUB_WORKFLOW: 'Core',
          JOB_CHECK_RUN_ID: '',
        },
      })

      assert.strictEqual(code, 0)
      const xml = fs.readFileSync(junitFile, 'utf8')
      assert.match(xml, /<property name="ci\.pipeline\.url" value="https:\/\/github\.com\/DataDog\/dd-trace-js\/actions\/runs\/123"\/>/)
      assert.doesNotMatch(xml, /GITHUB_RUN_ATTEMPT/)
      assert.doesNotMatch(xml, /JOB_CHECK_RUN_ID/)
      assert.doesNotMatch(xml, /DD_GITHUB_JOB_NAME/)
    } finally {
      fs.rmSync(junitFile, { force: true })
      fs.rmSync(path.join(repoRoot, '.junit-tmp'), { force: true, recursive: true })
    }
  })

  {
    const sigintTest = process.platform === 'win32' ? it.skip : it

    // Windows does not support the SIGINT process semantics exercised here.
    sigintTest('preserves the SIGINT exit code on user interrupt', async function () {
      const fixture = path.join(fixturesDir, 'long-running.js')
      const { code } = await runParallel(['--', fixture], { killSignal: 'SIGINT', killOnFirstStdout: true })
      assert.strictEqual(code, 130)
    })
  }
})
