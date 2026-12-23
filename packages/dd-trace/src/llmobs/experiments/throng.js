'use strict'

const { spawn } = require('node:child_process')
const { lstat } = require('node:fs/promises')
const { isAbsolute, join } = require('node:path')

const { getEnvironmentVariables } = require('../../config/helper')

const release = 'aqua:Mattbusel/throng@0.5.20'

/**
 * Build a read-only experiment task for a trusted, isolated repository.
 * Dataset values are plain prompts. The caller owns the checkout, model
 * and installation policy, never the experiment config or dataset. A timeout
 * stops the process group on POSIX and the direct child on Windows.
 *
 * @param {{ repo: string, model: string, install?: boolean, timeoutMs?: number }} options
 * @returns {(input: string) => Promise<string>}
 */
function createThrongTask ({ repo, model, install = false, timeoutMs = 300_000 }) {
  if (typeof repo !== 'string' || !isAbsolute(repo)) {
    throw new TypeError('An absolute repository path is required')
  }
  if (typeof model !== 'string' || !model.trim() || model.startsWith('-')) {
    throw new TypeError('A model is required')
  }
  if (typeof install !== 'boolean' || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new TypeError('Expected a boolean install flag and a positive timeout in milliseconds')
  }

  return async function throngPlan (input) {
    if (typeof input !== 'string' || !input.trim()) {
      throw new TypeError('Throng expects a non-empty string input')
    }

    // Throng reads repository settings and discovers MCP servers even in plan mode.
    await Promise.all(['.mcp.json', '.throng/mcp.json', '.throng/config.toml'].map(async name => {
      try {
        await lstat(join(repo, name))
      } catch (err) {
        if (err.code === 'ENOENT') return
      }
      throw new Error('Throng experiments require a checkout without repository MCP or model configuration')
    }))

    const options = { cwd: repo, timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }
    let binary = 'throng'
    if (install) {
      // Launch the resolved binary directly so timeouts also stop the agent on Windows.
      await run('mise', ['--no-config', 'install', release], options)
      const resolved = await run('mise', ['--no-config', 'which', '--tool', release, 'throng'], options)
      binary = resolved.trim()
      if (!isAbsolute(binary)) throw new Error('Could not locate the installed Throng CLI')
    }

    const args = ['--repo', '.', '--mode', 'plan', '--model', model, '--json', '-p', '-']
    const stdout = await run(binary, args, options, input)
    const stream = stdout.trimEnd()
    let result
    try {
      result = JSON.parse(stream.slice(stream.lastIndexOf('\n') + 1))
    } catch {
      throw new Error('Missing final Throng result')
    }

    const text = result?.outcome?.text
    if (result?.type !== 'result' || result.exit_code !== 0 || result.outcome?.stopped ||
      typeof text !== 'string' || !text.trim()) {
      throw new Error('Throng did not finish a plan')
    }
    return text
  }
}

/**
 * @param {string} binary
 * @param {string[]} args
 * @param {{ cwd: string, timeout: number, maxBuffer: number, windowsHide: boolean }} options
 * @param {string} [input]
 * @returns {Promise<string>}
 */
function run (binary, args, options, input) {
  return new Promise((resolve, reject) => {
    const { timeout, maxBuffer, ...settings } = options
    const detached = process.platform !== 'win32'
    // Don't preload application code into the supervisor. Restore NODE_OPTIONS only for its command.
    const { NODE_OPTIONS, ...env } = detached ? getEnvironmentVariables() : {}
    const child = detached
      ? spawn(process.execPath, [join(__dirname, 'throng-supervisor.js'), binary, ...args], {
        ...settings,
        detached: true,
        env,
        stdio: ['pipe', 'pipe', 'ignore', 'ipc'],
      })
      : spawn(binary, args, { ...settings, stdio: ['pipe', 'pipe', 'ignore'] })
    const chunks = []
    let bytes = 0
    let failed = false
    let completed = false
    const timer = setTimeout(stop, timeout)

    function stop () {
      if (failed) return
      failed = true
      clearTimeout(timer)
      if (detached) {
        if (child.connected) child.disconnect()
      } else if (child.pid && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
      }
      // Experiment errors are recorded remotely. Never include stderr or raw events.
      reject(new Error('Throng task process failed or timed out'))
    }

    child.once('error', stop)
    child.stdin.once('error', stop)
    child.stdout.once('error', stop)
    child.stdout.on('data', chunk => {
      bytes += chunk.length
      if (bytes > maxBuffer) return stop()
      chunks.push(chunk)
    })
    if (detached) {
      child.once('message', message => {
        completed = message === 'complete'
      })
    }
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      const success = detached ? completed && signal === 'SIGKILL' : code === 0
      if (!success) return stop()
      if (!failed) resolve(Buffer.concat(chunks).toString('utf8'))
    })
    if (detached && child.pid) child.send({ nodeOptions: NODE_OPTIONS })
    child.stdin.end(input)
  })
}

module.exports = createThrongTask
