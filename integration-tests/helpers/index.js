'use strict'

const assert = require('assert')
const childProcess = require('child_process')
const { exec, execSync, fork, spawn } = childProcess
const { once } = require('node:events')
const { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } = require('fs')
const fs = require('fs/promises')
const http = require('http')
const { builtinModules } = require('module')
const os = require('os')
const path = require('path')
const { inspect, promisify } = require('util')

const execAsync = promisify(exec)

const id = require('../../packages/dd-trace/src/id')
const { getCappedRange } = require('../../packages/dd-trace/test/plugins/versions')
const {
  FLUSH_SIGNAL_KEY,
  isCoverageActive,
  resolveCoverageRoot,
} = require('../coverage/runtime')
const { FakeCiVisIntake } = require('../ci-visibility-intake')
const { pluginRuntimeOptions } = require('../bun/plugin-runtime')
const FakeAgent = require('./fake-agent')
const { BUN, BUN_CONFIG, withBun } = require('./bun')

const sandboxRoot = path.join(os.tmpdir(), id().toString())
const hookFile = 'dd-trace/loader-hook.mjs'

const { DEBUG } = process.env

// This is set by the setShouldKill function
let shouldKill

// Symbol constants for dynamic value matching in assertObjectContains
const ANY_STRING = Symbol('test.ANY_STRING')
const ANY_NUMBER = Symbol('test.ANY_NUMBER')
const ANY_VALUE = Symbol('test.ANY_VALUE')
const defaultStopProcTimeoutMs = 2_000
const processGroupClosePromises = new WeakMap()

/**
 * @param {string} out
 * @param {string} expectedOut
 */
function assertOutputMatchesInOrder (out, expectedOut) {
  let offset = 0
  let expectedOffset = 0

  while (expectedOffset < expectedOut.length) {
    const newline = expectedOut.indexOf('\n', expectedOffset)
    const end = newline === -1 ? expectedOut.length : newline + 1
    const expectedLine = expectedOut.slice(expectedOffset, end)
    const match = out.slice(offset).match(new RegExp(expectedLine))

    assert.notStrictEqual(
      match,
      null,
      `output "${out}" does not contain expected output line "${expectedLine}" after offset ${offset}`
    )
    offset += match.index + match[0].length
    expectedOffset = end
  }
}

/**
 * @param {string} filename
 * @param {string} cwd
 * @param {string|((out: Promise<string>) => void)} expectedOut
 * @param {string} expectedSource
 */
async function runAndCheckOutput (filename, cwd, expectedOut, expectedSource) {
  const proc = spawn(process.execPath, [filename], { cwd, stdio: 'pipe' })
  assert.notStrictEqual(proc.pid, undefined, 'Process PID is not available')
  const pid = proc.pid
  const out = await new Promise((resolve, reject) => {
    proc.once('error', reject)
    const out = []
    proc.stdout.on('data', data => {
      out.push(data)
    })
    proc.stderr.pipe(process.stdout)
    proc.once('exit', () => resolve(Buffer.concat(out).toString('utf8')))
    if (shouldKill) {
      setTimeout(() => {
        if (proc.exitCode === null) proc.kill()
      }, 1000) // TODO this introduces flakiness. find a better way to end the process.
    }
  })
  if (typeof expectedOut === 'function') {
    expectedOut(out)
  } else {
    if (process.env.DD_TRACE_DEBUG) {
      assertOutputMatchesInOrder(out, expectedOut)
    } else {
      assert.match(out, new RegExp(expectedOut), `output "${out}" does not contain expected output "${expectedOut}"`)
    }
  }

  if (expectedSource) {
    assert.match(out, new RegExp(`instrumentation source: ${expectedSource}`),
      `Expected the process to output "${expectedSource}", but logs only contain: "${out}"`)
  }
  return pid
}

// This is set by the useSandbox function
let sandbox

/**
 * This _must_ be used with the useSandbox function
 *
 * @param {string} filename
 * @param {string|((out: Promise<string>) => void)} expectedOut
 * @param {string[]} expectedTelemetryPoints
 * @param {string} expectedSource
 */
async function runAndCheckWithTelemetry (filename, expectedOut, expectedTelemetryPoints, expectedSource) {
  const cwd = sandbox.folder
  const cleanup = telemetryForwarder(expectedTelemetryPoints.length > 0)
  const pid = await runAndCheckOutput(filename, cwd, expectedOut, expectedSource)
  const msgs = await cleanup()
  if (expectedTelemetryPoints.length === 0) {
    // assert no telemetry sent
    assert.strictEqual(msgs.length, 0, `Expected no telemetry, but got:\n${
      msgs.map(msg => JSON.stringify(msg[1].points)).join('\n')
    }`)
  } else {
    assertTelemetryPoints(pid, msgs, expectedTelemetryPoints)
  }
}

/**
 * @param {number} pid
 * @param {[string, { metadata: Record<string, unknown>, points: { name: string, tags: string[] }[] }][]} msgs
 * @param {string[]} expectedTelemetryPoints
 */
function assertTelemetryPoints (pid, msgs, expectedTelemetryPoints) {
  let points = []
  for (const [telemetryType, data] of msgs) {
    assert.strictEqual(telemetryType, 'library_entrypoint')
    assertMetadata(data.metadata, pid)
    points = points.concat(data.points)
  }
  const expectedPoints = getPoints(...expectedTelemetryPoints)
  // Sort since data can come in in any order.
  assert.deepStrictEqual(points.sort(pointsSorter), expectedPoints.sort(pointsSorter))

  function pointsSorter (a, b) {
    a = a.name + '\t' + a.tags.join(',')
    b = b.name + '\t' + b.tags.join(',')
    return a === b ? 0 : a < b ? -1 : 1
  }

  /**
   * @param {...string} args
   * @returns {{ name: string, tags: string[] }[]}
   */
  function getPoints (...args) {
    const expectedPoints = []
    for (let i = 0; i < args.length; i += 2) {
      expectedPoints.push({
        name: 'library_entrypoint.' + args[i],
        tags: args[i + 1].split(',').filter(Boolean),
      })
    }
    return expectedPoints
  }

  /**
   * @param {Record<string, unknown>} actualMetadata
   * @param {number} pid
   */
  function assertMetadata (actualMetadata, pid) {
    const expectedBasicMetadata = {
      language_name: 'nodejs',
      language_version: process.versions.node,
      runtime_name: 'nodejs',
      runtime_version: process.versions.node,
      tracer_version: require('../../package.json').version,
      pid,
    }

    // Validate basic metadata
    for (const key of Object.keys(expectedBasicMetadata)) {
      assert.strictEqual(actualMetadata[key], expectedBasicMetadata[key])
    }

    // Validate result metadata is present and has valid values
    assert.strictEqual(typeof actualMetadata.result, 'string')
    assert.strictEqual(typeof actualMetadata.result_class, 'string')
    assert.strictEqual(typeof actualMetadata.result_reason, 'string')
    assert(actualMetadata.result, 'result field should be present')
    assert(actualMetadata.result_class, 'result_class field should be present')
    assert(actualMetadata.result_reason, 'result_reason field should be present')

    // Check that result metadata has expected values for telemetry scenarios
    const validResults = ['success', 'abort', 'error', 'unknown']
    const validResultClasses = ['success', 'incompatible_runtime', 'incompatible_library', 'internal_error', 'unknown']

    assert(validResults.includes(actualMetadata.result), `Invalid result: ${actualMetadata.result}`)
    assert(validResultClasses.includes(actualMetadata.result_class),
      `Invalid result_class: ${actualMetadata.result_class}`)
  }
}

/**
 * @typedef {childProcess.ChildProcess & {
 *   url: string,
 *   stdout: import('node:stream').Readable,
 *   stderr: import('node:stream').Readable
 * }} SpawnedProcess
 * @typedef {Promise<void> & {
 *   proc: SpawnedProcess
 * }} ExpectedExitPromise
 */

class ProcessTimeoutError extends Error {
  /**
   * @param {number} timeoutMs
   */
  constructor (timeoutMs) {
    super(`Process did not exit within ${timeoutMs} ms.`)
    this.code = 'ERR_PROCESS_TIMEOUT'
  }
}

/**
 * Spawns a Node.js script in a child process and returns a promise that resolves when the process is ready.
 *
 * This function expects the spawned process to stay alive (e.g., a server). If the process exits
 * (even with code 0), the promise will reject with an error.
 *
 * For processes that are expected to run and exit cleanly, use `spawnProcAndExpectExit` instead.
 *
 * @param {string|URL} filename - The filename of the Node.js script to spawn in a child process.
 * @param {childProcess.ForkOptions} [options] - The options to pass to the child process.
 * @param {(data: Buffer) => void} [stdioHandler] - A function that's called with one data argument to handle the
 *   standard output of the child process. If not provided, the output will be logged to the console.
 * @param {(data: Buffer) => void} [stderrHandler] - A function that's called with one data argument to handle the
 *   standard error of the child process. If not provided, the error will be logged to the console.
 * @returns {Promise<SpawnedProcess>} A promise that resolves with a SpawnedProcess when the process is ready.
 *   The returned `SpawnedProcess` will have a `url` property that can be accessed to get the server URL.
 *   Note: Accessing `url` before the spawned process sends its port message will throw an error.
 */
function spawnProc (filename, options = {}, stdioHandler, stderrHandler) {
  const proc = spawnProcImpl(filename, options, stdioHandler, stderrHandler)

  let urlValue
  Object.defineProperty(proc, 'url', {
    get () {
      if (urlValue === undefined) {
        throw new Error('Process URL is not available yet. The spawned process has not sent a port message.')
      }
      return urlValue
    },
    set (value) {
      urlValue = value
    },
    enumerable: true,
    configurable: true,
  })

  return new Promise((resolve, reject) => {
    proc
      .on('message', (/** @type {{ port?: unknown }} */ { port }) => {
        if (typeof port !== 'number' && typeof port !== 'string') {
          return reject(new Error(`${filename} sent invalid port: ${port}. Expected a number or string.`))
        }
        proc.url = `http://localhost:${port}`
        resolve(proc)
      })
      .once('error', reject)
      .once('exit', code => {
        reject(new Error(`Process exited with status code ${code}.`))
      })
  })
}

/**
 * Spawns a Node.js script in a child process that is expected to run and exit cleanly.
 *
 * This function expects the process to complete and exit with code 0, in which case the returned promise resolves.
 * Use this for short-lived processes like validation scripts or tests that run to completion.
 *
 * For long-running processes (like servers) that should not exit, use `spawnProc` instead.
 *
 * @param {string|URL} filename - The filename of the Node.js script to spawn in a child process.
 * @param {childProcess.ForkOptions} [options] - The options to pass to the child process.
 * @param {(data: Buffer) => void} [stdioHandler] - A function that's called with one data argument to handle the
 *   standard output of the child process. If not provided, the output will be logged to the console.
 * @param {(data: Buffer) => void} [stderrHandler] - A function that's called with one data argument to handle the
 *   standard error of the child process. If not provided, the error will be logged to the console.
 * @param {number} [timeoutMs] - Maximum time to wait for the process to exit.
 * @returns {ExpectedExitPromise}
 */
function spawnProcAndExpectExit (filename, options = {}, stdioHandler, stderrHandler, timeoutMs) {
  const proc = spawnProcImpl(filename, options, stdioHandler, stderrHandler)

  const completed = /** @type {ExpectedExitPromise} */ (new Promise((resolve, reject) => {
    let timeout
    let timedOut = false

    proc.once('error', onError)
    proc.once('exit', onExit)

    if (timeoutMs !== undefined) {
      timeout = setTimeout(onTimeout, timeoutMs)
    }

    async function onTimeout () {
      timedOut = true
      const timeoutError = new ProcessTimeoutError(timeoutMs)

      try {
        await stopProc(proc)
        cleanup()
        reject(timeoutError)
      } catch (error) {
        cleanup()
        reject(error)
      }
    }

    /**
     * @param {Error} error
     */
    function onError (error) {
      if (timedOut) return
      cleanup()
      reject(error)
    }

    /**
     * @param {number|null} code
     */
    function onExit (code) {
      if (timedOut) return
      cleanup()
      if (code !== 0) {
        reject(new Error(`Process exited with status code ${code}.`))
        return
      }
      resolve()
    }

    function cleanup () {
      clearTimeout(timeout)
      proc.removeListener('error', onError)
      proc.removeListener('exit', onExit)
    }
  }))

  completed.proc = proc
  return completed
}

/**
 * Stop a process and wait for it to fully exit.
 *
 * Sends `signal` first, waits up to `timeoutMs`, and escalates to `SIGKILL` if needed.
 *
 * @param {childProcess.ChildProcess|undefined} proc - Process to stop.
 * @param {object} [options] - Stop options.
 * @param {keyof import('node:os').SignalConstants} [options.signal] - Signal to send before escalating.
 *   Defaults to `SIGTERM`.
 * @param {number} [options.timeoutMs] - Max wait per signal in milliseconds. Defaults to the stop-proc timeout.
 * @returns {Promise<void>}
 */
async function stopProc (proc, options = {}) {
  if (!proc) return

  const processGroupClosed = processGroupClosePromises.get(proc)
  if (processGroupClosed) {
    const signal = options.signal ?? 'SIGTERM'
    const timeoutMs = options.timeoutMs ?? defaultStopProcTimeoutMs

    try {
      let closed
      try {
        killProcessGroup(proc, signal)
        closed = await waitForPromise(processGroupClosed, timeoutMs)
      } finally {
        // Also stop descendants that ignore the initial signal or close their pipes before exiting.
        killProcessGroup(proc, 'SIGKILL')
      }

      if (!closed && !await waitForPromise(processGroupClosed, timeoutMs)) {
        throw new Error(`Process group ${proc.pid} did not close after SIGKILL`)
      }
    } finally {
      processGroupClosePromises.delete(proc)
    }
    return
  }

  if (proc.exitCode !== null || proc.signalCode !== null) return

  const signal = options.signal ?? 'SIGTERM'
  const timeoutMs = options.timeoutMs ?? defaultStopProcTimeoutMs

  // Windows SIGTERM is forceful and skips the child's signal-flush hook, so ask the bootstrap to
  // flush its V8 coverage via the IPC sentinel first and give it a chance to exit cleanly. Any
  // preserved foreign-directory profiles are folded into the collector on the ensuing `exit`.
  if (process.platform === 'win32' && isCoverageActive() && proc.connected) {
    proc.send({ [FLUSH_SIGNAL_KEY]: true }, () => {})
    if (await waitForProcExit(proc, timeoutMs)) return
  }

  proc.kill(signal)

  const exitedAfterInitialSignal = await waitForProcExit(proc, timeoutMs)
  if (exitedAfterInitialSignal) return

  proc.kill('SIGKILL')
  const exitedAfterSigkill = await waitForProcExit(proc, timeoutMs)

  if (!exitedAfterSigkill) {
    throw new Error(`Process ${proc.pid} did not exit after SIGKILL`)
  }
}

/**
 * Runs a shell command in an isolated process group on POSIX so cleanup can
 * stop descendants even after the shell exits.
 *
 * @param {string} command - Shell command to run.
 * @param {childProcess.ExecOptions} [options] - Process options.
 * @returns {childProcess.ChildProcess}
 */
function execInProcessGroup (command, options = {}) {
  if (process.platform === 'win32') return exec(command, options)

  const proc = spawn(command, { ...options, shell: options.shell || true, detached: true })
  // Like exec(), drain output even when the caller does not consume it.
  proc.stdout.resume()
  proc.stderr.resume()
  const closed = once(proc, 'close')
  closed.catch(() => {})
  if (proc.pid !== undefined) processGroupClosePromises.set(proc, closed)
  return proc
}

/**
 * @param {childProcess.ChildProcess} proc - Process whose group should be stopped.
 * @param {keyof import('node:os').SignalConstants} signal - Signal to send.
 */
function killProcessGroup (proc, signal) {
  try {
    process.kill(-proc.pid, signal)
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

/**
 * @param {Promise<unknown>} promise - Promise to wait for.
 * @param {number} timeoutMs - Max time to wait in milliseconds.
 * @returns {Promise<boolean>} `true` if the promise resolved before timeout.
 */
async function waitForPromise (promise, timeoutMs) {
  let timeout
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise(resolve => { timeout = setTimeout(resolve, timeoutMs, false) }),
    ])
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * Tear down a Test Optimization integration fixture between tests.
 *
 * Awaits each step so the next test starts from a clean slate — letting the
 * previous child outlive `afterEach` leaks sockets and file descriptors that
 * the next Cypress / Playwright run then races against.
 *
 * @param {object} env
 * @param {childProcess.ChildProcess} [env.childProcess] - Test child to stop.
 * @param {import('http').Server} [env.webAppServer] - Web fixture server to close.
 * @param {FakeAgent} [env.receiver] - Fake agent / intake to stop.
 * @returns {Promise<void>}
 */
async function stopCiVisTestEnv ({ childProcess, webAppServer, receiver }) {
  await stopProc(childProcess)
  if (webAppServer?.listening) {
    await /** @type {Promise<void>} */ (new Promise((resolve) => webAppServer.close(() => resolve())))
  }
  await receiver?.stop()
}

/**
 * Wait for a process to exit for up to `timeoutMs`.
 *
 * @param {childProcess.ChildProcess} proc - Process to wait for.
 * @param {number} timeoutMs - Max time to wait in milliseconds.
 * @returns {Promise<boolean>} `true` if the process exited before timeout.
 */
function waitForProcExit (proc, timeoutMs) {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve(true)
  }

  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      proc.removeListener('exit', onExit)
      resolve(false)
    }, timeoutMs)

    proc.once('exit', onExit)

    function onExit () {
      clearTimeout(timeout)
      resolve(true)
    }
  })
}

/**
 * Internal implementation for spawnProc and spawnProcAndAllowExit.
 *
 * @param {string|URL} filename
 * @param {childProcess.ForkOptions} options
 * @param {(data: Buffer) => void} [stdioHandler]
 * @param {(data: Buffer) => void} [stderrHandler]
 * @returns {SpawnedProcess}
 */
function spawnProcImpl (filename, options, stdioHandler, stderrHandler) {
  // When stdio is 'pipe', stdout/stderr are guaranteed non-null.
  const proc = /** @type {SpawnedProcess} */ (fork(filename, {
    ...pluginRuntimeOptions(options),
    stdio: 'pipe',
  }))

  proc.stdout.on('data', data => {
    if (stdioHandler) {
      stdioHandler(data)
    }
    // eslint-disable-next-line no-console
    if (!options.silent) console.log(data.toString())
  })

  proc.stderr.on('data', data => {
    if (stderrHandler) {
      stderrHandler(data)
    }
    // eslint-disable-next-line no-console
    if (!options.silent) console.error(data.toString())
  })

  return proc
}

function log (...args) {
  DEBUG === 'true' && console.log(...args) // eslint-disable-line no-console
}

function error (...args) {
  DEBUG === 'true' && console.error(...args) // eslint-disable-line no-console
}

/**
 * @param {string} command
 * @param {import('child_process').ExecSyncOptions} [options]
 */
function execHelper (command, options) {
  try {
    log('Exec START: ', command)
    execSync(command, options)
    log('Exec SUCCESS: ', command)
  } catch (execError) {
    error('Exec ERROR: ', command, execError)
    throw execError
  }
}

/**
 * @param {string} command
 * @param {import('child_process').ExecOptions} [options]
 */
async function execHelperAsync (command, options) {
  try {
    log('Exec START: ', command)
    await execAsync(command, options)
    log('Exec SUCCESS: ', command)
  } catch (execError) {
    error('Exec ERROR: ', command, execError)
    throw execError
  }
}

/**
 * @param {string} phase
 * @param {string} args
 * @param {import('node:child_process').ExecSyncOptions} options
 */
function addSandboxPackages (phase, args, options) {
  const startedAt = performance.now()
  try {
    execHelper(`${BUN} add ${args}`, options)
  } catch (error) {
    const elapsedMs = Math.round(performance.now() - startedAt)
    // eslint-disable-next-line no-console
    console.error('Bun failed to install %s after %d ms (timeout %d ms)', phase, elapsedMs, options.timeout)
    throw error
  }
}

/**
 * @param {string} tarballPath
 * @param {typeof process.env} env
 * @returns {Promise<void>}
 */
async function packTarball (tarballPath, env) {
  const { prepack } = require('../../package.json').scripts
  await execHelperAsync(prepack, { env })
  // Native V8 coverage reads execution straight from the installed (uninstrumented) sources, so
  // there is no pre-instrumentation step: the tarball is always a plain pack.
  await execHelperAsync(`${BUN} pm pack --ignore-scripts --quiet --gzip-level 0 --filename ${tarballPath}`, { env })
  log('Tarball packed successfully:', tarballPath)
}

/**
 * Fixture sources can overlap, so copy them in order.
 *
 * @param {string[]} integrationTestsPaths - Source paths to copy from.
 * @param {string} folder - Destination sandbox folder.
 */
async function copyIntegrationTests (integrationTestsPaths, folder) {
  for (const source of integrationTestsPaths) {
    if (process.platform === 'win32') {
      await execHelperAsync(`Copy-Item -Recurse -Path "${source}" -Destination "${folder}"`, {
        shell: 'powershell.exe',
      })
    } else {
      await execHelperAsync(`cp -R ${source} ${folder}`)
    }
  }
}

/**
 * Pack the tarball with file locking to coordinate between parallel workers.
 * Only one worker will pack the tarball, others will wait for it to be ready.
 *
 * @param {string} tarballPath - The path where the tarball should be created
 * @param {typeof process.env} env - The environment to use for the pack command
 * @returns {Promise<void>}
 */
async function packTarballWithLock (tarballPath, env) {
  if (existsSync(tarballPath)) {
    log('Tarball already exists:', tarballPath)
    return
  }

  const lockFile = `${tarballPath}.lock`
  let lockFd

  try {
    // Try to acquire the lock by creating the lock file exclusively
    lockFd = await fs.open(lockFile, 'wx')
    log('Lock acquired, packing tarball:', tarballPath)

    // Double-check if tarball was created while we were acquiring the lock
    if (existsSync(tarballPath)) {
      log('Tarball already exists (created while waiting for lock):', tarballPath)
      return
    }

    // We have the lock, pack the tarball
    await packTarball(tarballPath, env)
  } catch (err) {
    if (err.code === 'EEXIST') {
      // Lock exists, another process is packing - wait for the tarball to appear
      log('Lock file exists, waiting for tarball:', tarballPath)

      while (!existsSync(tarballPath)) {
        await new Promise(resolve => setTimeout(resolve, 100))
        if (!existsSync(lockFile) && !existsSync(tarballPath)) {
          // Lock holder failed without creating the tarball, retry from scratch
          log('Lock released without tarball, retrying:', tarballPath)
          return packTarballWithLock(tarballPath, env)
        }
      }

      log('Tarball ready:', tarballPath)
    } else {
      throw err
    }
  } finally {
    if (lockFd) {
      await lockFd.close().catch(() => {})
      await fs.unlink(lockFile).catch(() => {})
    }
  }
}

/**
 * @param {string[]} dependencies
 * @param {boolean} isGitRepo
 * @param {string[]} integrationTestsPaths
 * @param {string} [followUpCommand]
 * @param {{ useCheckoutTracer?: boolean }} [options]
 */
async function createSandbox (
  dependencies = [],
  isGitRepo = false,
  integrationTestsPaths = ['./integration-tests/*'],
  followUpCommand,
  { useCheckoutTracer = false } = {}
) {
  const cappedDependencies = dependencies.map(dep => {
    if (builtinModules.includes(dep)) return dep

    const match = dep.replaceAll(/['"]/g, '').match(/^(@?[^@]+)(@(.+))?$/)

    assert.notStrictEqual(match, null, `Invalid dependency format: ${dep}`)

    const name = match[1]
    const range = match[3] || ''
    const cappedRange = getCappedRange(name, range)

    return `"${name}@${cappedRange}"`
  })

  // We might use NODE_OPTIONS to init the tracer. We don't want this to affect this operations
  const { NODE_OPTIONS, ...restOfEnv } = withBun(process.env)
  const noSandbox = String(process.env.TESTING_NO_INTEGRATION_SANDBOX)
  if (!useCheckoutTracer && (noSandbox === '1' || noSandbox.toLowerCase() === 'true')) {
    // Execute integration tests without a sandbox. This is useful when you have other components
    // linked into dd-trace and want to run the integration tests against them.

    // Link dd-trace to itself, then...
    execHelper(`${BUN} link --ignore-scripts`, { env: restOfEnv })
    execHelper(`${BUN} link --ignore-scripts --no-save dd-trace`, { env: restOfEnv })
    // ... run the tests in the current directory.
    return {
      coverageRoot: resolveCoverageRoot({ cwd: process.cwd() }),
      folder: path.join(process.cwd(), 'integration-tests'),
      remove: async () => {},
    }
  }
  const folder = path.join(sandboxRoot, id().toString())
  const tarballEnv = process.env.DD_TEST_SANDBOX_TARBALL_PATH
  const out = tarballEnv && tarballEnv !== '0' && tarballEnv !== 'false'
    ? tarballEnv
    : path.join(sandboxRoot, 'dd-trace.tgz')

  await fs.mkdir(folder, { recursive: true })
  // Give Bun time to retry a stalled request within the 60-second tarball install deadline.
  const addEnv = restOfEnv.CI === 'true'
    ? { BUN_CONFIG_HTTP_IDLE_TIMEOUT: '15', ...restOfEnv }
    : restOfEnv
  const addOptions = { cwd: folder, env: addEnv, timeout: 60_000 }
  const addFlags = [`--config=${JSON.stringify(BUN_CONFIG)}`, '--linker=hoisted', '--trust']

  // Tarball packing and integration-tests copy touch independent paths (sandbox root vs. the
  // sandbox folder) and neither writes anything `bun add` will read, so run them concurrently.
  await Promise.all([
    useCheckoutTracer ? undefined : packTarballWithLock(out, restOfEnv),
    copyIntegrationTests(integrationTestsPaths, folder),
  ])

  if (process.env.OFFLINE === '1' || process.env.OFFLINE === 'true') {
    addFlags.push('--prefer-offline')
  }

  if (process.env.OMIT) {
    addFlags.push(...process.env.OMIT.split(',').map(omit => `--omit=${omit}`))
  }

  if (DEBUG !== 'true') {
    addFlags.push('--no-progress')
  }

  if (cappedDependencies.length > 0) {
    // knex 1.x pulls in the @vscode/sqlite3 fork, which compiles from source when no prebuilt matches the runner
    // and routinely runs past the 60s default.
    addSandboxPackages('fixture dependencies', `${cappedDependencies.join(' ')} ${addFlags.join(' ')}`, {
      ...addOptions,
      timeout: 300_000,
    })
  }

  if (useCheckoutTracer) {
    const tracerPackage = path.join(folder, 'node_modules', 'dd-trace')
    const checkout = path.resolve(__dirname, '../..')
    await fs.mkdir(tracerPackage, { recursive: true })
    await Promise.all([
      fs.writeFile(
        path.join(tracerPackage, 'package.json'),
        JSON.stringify({ name: 'dd-trace', version: '0.0.0-local', main: 'index.js' })
      ),
      fs.writeFile(path.join(tracerPackage, 'index.js'), `module.exports = require(${JSON.stringify(checkout)})\n`),
    ])
  } else {
    addSandboxPackages('dd-trace tarball', `file:${out} ${[...addFlags, '--ignore-scripts'].join(' ')}`, addOptions)
  }

  if (process.platform === 'win32') {
    // On Windows, we can only sync entire filesystem volume caches.
    execHelper(`Write-VolumeCache ${folder[0]}`, { shell: 'powershell.exe' })
  } else {
    execHelper(`sync ${folder}`)
  }

  if (followUpCommand) {
    execHelper(followUpCommand, { cwd: folder, env: restOfEnv })
  }

  if (isGitRepo) {
    execHelper('git init', { cwd: folder })
    // These sandboxes are removed right after tests, so disable detached Git maintenance in them.
    execHelper('git config gc.auto 0', { cwd: folder })
    execHelper('git config maintenance.auto false', { cwd: folder })
    await fs.writeFile(path.join(folder, '.gitignore'), 'node_modules/', { flush: true })
    execHelper('git config user.email "john@doe.com"', { cwd: folder })
    execHelper('git config user.name "John Doe"', { cwd: folder })
    execHelper('git config commit.gpgsign false', { cwd: folder })

    // Create a unique local bare repo for this test
    const localRemotePath = path.join(folder, '..', `${path.basename(folder)}-remote.git`)
    if (!existsSync(localRemotePath)) {
      execHelper(`git init --bare ${localRemotePath}`)
      // Keep the temporary bare remote from starting detached maintenance during local pushes.
      execHelper(`git --git-dir=${localRemotePath} config gc.auto 0`)
      execHelper(`git --git-dir=${localRemotePath} config maintenance.auto false`)
    }

    execHelper('git add -A', { cwd: folder })
    execHelper('git commit -m "first commit" --no-verify', { cwd: folder })
    execHelper(`git remote add origin ${localRemotePath}`, { cwd: folder })
    execHelper('git push --set-upstream origin HEAD', { cwd: folder })
  }

  return {
    coverageRoot: resolveCoverageRoot({ cwd: folder }),
    folder,
    remove: async () => {
      // No coverage finalize step: every process already wrote its V8 profile to the shared
      // collector dir (outside the sandbox), so deleting the sandbox folder loses nothing.
      // Use `exec` below, instead of `fs.rm` to keep support for older Node.js versions, since this code is called in
      // our `integration-guardrails` GitHub Actions workflow
      if (process.platform === 'win32') {
        return execHelper(`Remove-Item -Recurse -Path "${folder}"`, { shell: 'powershell.exe' })
      } else {
        return execHelper(`rm -rf ${folder}`)
      }
    },
  }
}

/**
 * @typedef {'destructure' | 'direct' | 'namespace'} NamedExportBinding
 * @typedef {object} ImportVariantOptions
 * @property {string} bindingName
 * @property {string} packageName
 * @property {boolean} defaultExport
 * @property {string[]} namedExports
 * @property {NamedExportBinding} [namedExportBinding]
 * @typedef {Record<string, string>} ImportVariants
 * @typedef {Record<string, string>} ImportVariantFiles
 */

/**
 * @param {ImportVariantOptions} options
 * @returns {ImportVariants}
 */
function createImportVariants (options) {
  const {
    bindingName,
    packageName,
    defaultExport,
    namedExports,
    namedExportBinding,
  } = options
  assert(defaultExport || namedExports.length, 'At least one default or named export is required')
  assert(!namedExports.length || namedExportBinding, 'Named exports require a binding style')
  assert(
    !namedExportBinding ||
    namedExportBinding === 'destructure' ||
    namedExportBinding === 'direct' ||
    namedExportBinding === 'namespace',
    `Unknown named export binding style: ${namedExportBinding}`
  )
  assert(
    namedExportBinding !== 'direct' || namedExports.length === 1,
    'Direct named export bindings require exactly one export'
  )

  const variants = {}
  const namespaceName = `mod${bindingName[0].toUpperCase()}${bindingName.slice(1)}`

  if (defaultExport) {
    variants.default = `import ${bindingName} from '${packageName}'`
    variants['default-as-named'] = `import { default as ${bindingName} } from '${packageName}'`
    variants['default-from-namespace'] =
      `import * as ${namespaceName} from '${packageName}'; const ${bindingName} = ${namespaceName}.default`
  }

  if (namedExports.length) {
    if (namedExportBinding === 'direct') {
      const [namedExport] = namedExports
      const importBinding = namedExport === bindingName ? namedExport : `${namedExport} as ${bindingName}`
      variants.named = `import { ${importBinding} } from '${packageName}'`
      variants['named-from-namespace'] =
        `import * as ${namespaceName} from '${packageName}'; const ${bindingName} = ${namespaceName}.${namedExport}`
    } else if (namedExportBinding === 'namespace') {
      const exportsList = namedExports.join(', ')
      variants.named = `import { ${exportsList} } from '${packageName}'; const ${bindingName} = { ${exportsList} }`
      variants['named-from-namespace'] = `import * as ${bindingName} from '${packageName}'`
    } else {
      const exportsList = namedExports.join(', ')
      variants.named = `import { ${exportsList} } from '${packageName}'`
      variants['named-from-namespace'] =
        `import * as ${bindingName} from '${packageName}'; const { ${exportsList} } = ${bindingName}`
    }
  }

  return variants
}

/**
 * @param {string} filename - The file that will be copied and modified for each variant.
 * @param {ImportVariants} variants - Import statements keyed by variant name.
 * @param {ImportVariantFiles} variantFilenames - Resulting filenames keyed by variant name.
 */
function writeSandboxVariants (filename, variants, variantFilenames) {
  const origFileData = readFileSync(path.join(sandbox.folder, filename), 'utf8')
  const baseVariant = variants.default ? 'default' : 'named'

  for (const [variant, value] of Object.entries(variants)) {
    const variantFilename = variantFilenames[variant]
    let newFileData = origFileData
    if (variant !== baseVariant) {
      const baseValue = variants[baseVariant]
      assert(baseValue, `Missing ${baseVariant} variant`)
      newFileData = origFileData.replace(baseValue, `${value}`)
      if (newFileData === origFileData) throw Error(`Unable to match ${baseVariant}`)
    }
    writeFileSync(path.join(sandbox.folder, variantFilename), newFileData)
  }
}

/**
 * Call after useSandbox so variant materialization runs after the sandbox setup.
 *
 * @param {string} filename - The file that will be copied and modified for each import variant.
 * @param {ImportVariantOptions} options
 * @returns {ImportVariantFiles} Resulting filenames keyed by variant name.
 */
function varySandbox (filename, options) {
  const variants = createImportVariants(options)
  const { name: prefix, ext: suffix } = path.parse(filename)
  const variantFilenames = {}

  for (const variant of Object.keys(variants)) {
    variantFilenames[variant] = `${prefix}-${variant}${suffix}`
  }

  before(function () {
    writeSandboxVariants(filename, variants, variantFilenames)
  })

  return variantFilenames
}

/**
 * @param {boolean} shouldExpectTelemetryPoints
 */
function telemetryForwarder (shouldExpectTelemetryPoints = true) {
  const forwarderOut = path.join(__dirname, 'output', `forwarder-${Date.now()}.out`)

  process.env.DD_TELEMETRY_FORWARDER_PATH = path.join(__dirname, '..', 'telemetry-forwarder.sh')
  process.env.FORWARDER_OUT = forwarderOut

  let retries = 0

  const tryAgain = async function () {
    retries += 1
    await new Promise(resolve => setTimeout(resolve, 100))
    return cleanup()
  }

  const cleanup = function () {
    /** @type {string[]} */
    let lines
    try {
      lines = readFileSync(forwarderOut, 'utf8').trim().split('\n')
    } catch (e) {
      if (shouldExpectTelemetryPoints && e.code === 'ENOENT' && retries < 10) {
        return tryAgain()
      }
      return []
    }
    /** @type {Array<[string, unknown]>} */
    const msgs = []
    for (const line of lines) {
      const [telemetryType, data] = line.split('\t')
      if (!data && retries < 10) {
        return tryAgain()
      }
      let parsed
      try {
        parsed = JSON.parse(data)
      } catch (e) {
        if (!data && retries < 10) {
          return tryAgain()
        }
        throw new SyntaxError(`error parsing data: ${e.message}\n${data}`, { cause: e })
      }
      msgs.push([telemetryType, parsed])
    }
    unlinkSync(forwarderOut)
    delete process.env.FORWARDER_OUT
    delete process.env.DD_TELEMETRY_FORWARDER_PATH
    return msgs
  }

  return cleanup
}

/**
 * @param {string | URL | Promise<string | URL | { url: string }> | { url: string }} url
 * @returns {Promise<import('http').IncomingMessage & { body: string }>}
 */
async function curl (url) {
  if (url !== null && typeof url === 'object') {
    if ('then' in url) {
      return curl(await url)
    }
    if ('url' in url) {
      url = url.url
    }
  }

  return new Promise((resolve, reject) => {
    http.get(url, res => {
      const bufs = []
      res.on('data', d => bufs.push(d))
      res.once('end', () => {
        resolve(Object.assign(res, { body: Buffer.concat(bufs).toString('utf8') }))
      })
      res.once('error', reject)
    }).once('error', reject)
  })
}

/**
 * @param {FakeAgent} agent
 * @param {string | URL | Promise<string | URL | { url: string }> | { url: string }} procOrUrl
 * @param {(res: { headers: Record<string, string>, payload: unknown[] }) => void} fn
 * @param {number} [timeout]
 * @param {number} [expectedMessageCount]
 * @param {boolean} [resolveAtFirstSuccess]
 */
async function curlAndAssertMessage (agent, procOrUrl, fn, timeout, expectedMessageCount, resolveAtFirstSuccess) {
  const resultPromise = agent.assertMessageReceived(fn, timeout, expectedMessageCount, resolveAtFirstSuccess)
  await curl(procOrUrl)
  return resultPromise
}

/**
 * @param {number} port
 * @returns {typeof process.env}
 */
function getCiVisAgentlessConfig (port) {
  // We remove GITHUB_WORKSPACE so the repository root is not assigned to dd-trace-js.
  // The outer workflow's GitHub metadata references commits that do not exist in the sandbox repository.
  // GITHUB_RUN_ID is Cucumber's primary key for GitHub detection; without it, the missing event file is ignored.
  // We remove MOCHA_OPTIONS so the test runner doesn't run the tests twice
  const { GITHUB_ACTIONS, GITHUB_EVENT_PATH, GITHUB_RUN_ID, GITHUB_WORKSPACE, MOCHA_OPTIONS, ...rest } = process.env
  return {
    ...rest,
    DATADOG_API_KEY: undefined,
    DD_API_KEY: '1',
    // Local Git now wins over CI metadata, and filesystem origins are omitted from repository URL tags.
    // Give this sandbox an explicit backend identity while keeping its filesystem remote for Git operations.
    DD_GIT_REPOSITORY_URL: 'https://example.com/dd-trace-js-integration-tests.git',
    DD_CIVISIBILITY_AGENTLESS_ENABLED: '1',
    DD_CIVISIBILITY_AGENTLESS_URL: `http://127.0.0.1:${port}`,
    NODE_OPTIONS: '-r dd-trace/ci/init',
    DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
  }
}

/**
 * @param {number} port
 * @returns {typeof process.env}
 */
function getCiVisEvpProxyConfig (port) {
  // We remove GITHUB_WORKSPACE so the repository root is not assigned to dd-trace-js.
  // The outer workflow's GitHub metadata references commits that do not exist in the sandbox repository.
  // GITHUB_RUN_ID is Cucumber's primary key for GitHub detection; without it, the missing event file is ignored.
  // We remove MOCHA_OPTIONS so the test runner doesn't run the tests twice
  const { GITHUB_ACTIONS, GITHUB_EVENT_PATH, GITHUB_RUN_ID, GITHUB_WORKSPACE, MOCHA_OPTIONS, ...rest } = process.env
  return {
    ...rest,
    DATADOG_API_KEY: undefined,
    DD_API_KEY: undefined,
    DD_GIT_REPOSITORY_URL: 'https://example.com/dd-trace-js-integration-tests.git',
    DD_TRACE_AGENT_PORT: String(port),
    NODE_OPTIONS: '-r dd-trace/ci/init',
    DD_CIVISIBILITY_AGENTLESS_ENABLED: '0',
    DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
  }
}

/**
 * @param {object[][]} spans
 * @param {string} name
 */
function checkSpansForServiceName (spans, name) {
  return spans.some((span) => span.some((nestedSpan) => nestedSpan.name === name))
}

/**
 * Exercise the full `cypress run` pipeline (config loader + setupNodeEvents +
 * spec resolution) once per matrix job so the first real test doesn't pay an
 * electron + NYC require-hook cold-start that exceeds the per-test gather window.
 * `cypress verify` only warms the binary; it leaves the run pipeline cold.
 *
 * The non-existent spec pattern makes cypress exit with "No specs found" *after*
 * loading config and plugins — that's the side-effect we want. The non-zero exit
 * code is intentionally ignored.
 *
 * `NODE_OPTIONS` is cleared because the workflow-level `-r ./ci/init` is relative
 * to the dd-trace repo root and won't resolve from inside the sandbox. The
 * coverage harness still prepends its NYC bootstrap via `patchExecOptions`, so
 * the require-hook cold-start is absorbed here too.
 *
 * @param {string} cwd - Sandbox folder where cypress is installed.
 * @returns {Promise<void>}
 */
function warmCypressBinary (cwd) {
  return new Promise(resolve => {
    childProcess.exec('./node_modules/.bin/cypress run --spec __ddwarmup_no_match__.cy.js', {
      cwd,
      timeout: 180_000,
      env: { ...process.env, NODE_OPTIONS: '' },
    }, () => resolve())
  })
}

/**
 * @typedef {Record<string, string|undefined>} AdditionalEnvArgs
 */

/**
 * Prepares spawn options for plugin integration tests.
 *
 * @param {string} cwd
 * @param {string} serverFile
 * @param {string|number} agentPort
 * @param {AdditionalEnvArgs} [additionalEnvArgs]
 * @param {string[]} [execArgv]
 * @param {(data: Buffer) => void} [stdioHandler]
 * @returns {{ filename: string, options: childProcess.ForkOptions,
 *   stdioHandler: ((data: Buffer) => void) | undefined }}
 */
function preparePluginIntegrationTestSpawnOptions (
  cwd, serverFile, agentPort, additionalEnvArgs, execArgv, stdioHandler
) {
  additionalEnvArgs = { ...additionalEnvArgs }

  let NODE_OPTIONS = `--loader=${hookFile}`
  if (additionalEnvArgs.NODE_OPTIONS !== undefined) {
    if (/--(loader|import)/.test(additionalEnvArgs.NODE_OPTIONS ?? '')) {
      NODE_OPTIONS = additionalEnvArgs.NODE_OPTIONS
    } else {
      NODE_OPTIONS += ` ${additionalEnvArgs.NODE_OPTIONS}`
    }
    delete additionalEnvArgs.NODE_OPTIONS
  }

  const scriptPath = path.join(cwd, serverFile)

  return {
    filename: scriptPath,
    options: {
      cwd,
      env: {
        ...process.env,
        NODE_OPTIONS,
        DD_TRACE_AGENT_PORT: String(agentPort),
        DD_TRACE_FLUSH_INTERVAL: '0',
        ...additionalEnvArgs,
      },
      execArgv,
    },
    stdioHandler,
  }
}

/**
 * Spawns a plugin integration test process that runs a long-lived server.
 *
 * The spawned process should call `process.send({ port })` to signal it's ready.
 * Use this for tests that spawn HTTP servers or other long-running processes.
 *
 * For short-lived scripts that run and exit, use `spawnPluginIntegrationTestProcAndExpectExit` instead.
 *
 * @param {string} cwd
 * @param {string} serverFile
 * @param {string|number} agentPort
 * @param {AdditionalEnvArgs} [additionalEnvArgs]
 * @param {string[]} [execArgv]
 * @param {(data: Buffer) => void} [stdioHandler]
 */
function spawnPluginIntegrationTestProc (cwd, serverFile, agentPort, additionalEnvArgs, execArgv, stdioHandler) {
  const { filename, options, stdioHandler: handler } =
    preparePluginIntegrationTestSpawnOptions(cwd, serverFile, agentPort, additionalEnvArgs, execArgv, stdioHandler)
  return spawnProc(filename, options, handler)
}

/**
 * Spawns a plugin integration test process that is expected to run and exit cleanly.
 *
 * Use this for short-lived test scripts that run instrumented code and exit (e.g., making a
 * fetch request, DNS lookup, etc.) rather than starting a long-running server.
 *
 * For tests that spawn a server which should stay alive, use `spawnPluginIntegrationTestProc` instead.
 *
 * @param {string} cwd
 * @param {string} serverFile
 * @param {string|number} agentPort
 * @param {AdditionalEnvArgs} [additionalEnvArgs]
 * @param {string[]} [execArgv]
 * @param {(data: Buffer) => void} [stdioHandler]
 * @param {number} [timeoutMs]
 */
function spawnPluginIntegrationTestProcAndExpectExit (
  cwd, serverFile, agentPort, additionalEnvArgs, execArgv, stdioHandler, timeoutMs
) {
  const { filename, options, stdioHandler: handler } =
    preparePluginIntegrationTestSpawnOptions(cwd, serverFile, agentPort, additionalEnvArgs, execArgv, stdioHandler)
  return spawnProcAndExpectExit(filename, options, handler, undefined, timeoutMs)
}

/**
 * @param {Record<string, string|undefined>} env
 */
function useEnv (env) {
  before(() => {
    Object.assign(process.env, env)
  })

  after(() => {
    for (const key of Object.keys(env)) {
      delete process.env[key]
    }
  })
}

/**
 * @param {string} cwd
 */
function installPlaywrightChromium (cwd) {
  const { NODE_OPTIONS, ...env } = process.env
  const { PLAYWRIGHT_BROWSERS_PATH } = env

  if (
    PLAYWRIGHT_BROWSERS_PATH &&
    existsSync(PLAYWRIGHT_BROWSERS_PATH) &&
    readdirSync(PLAYWRIGHT_BROWSERS_PATH).length > 0
  ) {
    return
  }

  execSync('npm exec --no -- playwright install chromium', { cwd, env, stdio: 'inherit' })
}

/**
 * @param {Parameters<createSandbox>} args
 */
function useSandbox (...args) {
  before(async function () {
    this.timeout(300_000)
    sandbox = await createSandbox(...args)
  })

  after(function () {
    this.timeout(30_000)
    return sandbox?.remove()
  })
}

function sandboxCwd () {
  return sandbox.folder
}

/**
 * @param {boolean} value
 */
function setShouldKill (value) {
  before(() => {
    shouldKill = value
  })

  after(() => {
    shouldKill = true
  })
}

// Implementation with optional matcher support (ANY_STRING, ANY_NUMBER, ANY_VALUE)
function assertObjectContainsImpl (actual, expected, msg, useMatchers) {
  if (expected === null || typeof expected !== 'object') {
    assert.strictEqual(actual, expected, msg)
    return
  }

  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${msg ?? ''}Expected array but got ${inspect(actual)}`)
    let startIndex = 0
    for (const expectedItem of expected) {
      let found = false
      for (let i = startIndex; i < actual.length; i++) {
        const actualItem = actual[i]
        try {
          if (expectedItem !== null && typeof expectedItem === 'object') {
            assertObjectContainsImpl(actualItem, expectedItem, msg, useMatchers)
          } else {
            assert.strictEqual(actualItem, expectedItem, msg)
          }
          startIndex = i + 1
          found = true
          break
        } catch {
          continue
        }
      }
      assert.ok(found, `${msg ?? ''}Expected array ${inspect(actual)} to contain ${inspect(expectedItem)}`)
    }
    return
  }

  assert.ok(typeof actual === 'object' && actual !== null, msg)

  for (const [key, val] of Object.entries(expected)) {
    assert.ok(Object.hasOwn(actual, key), msg)
    if (useMatchers && val === ANY_STRING) {
      assert.strictEqual(typeof actual[key], 'string', `Expected ${key} to be a string but got ${typeof actual[key]}`)
    } else if (useMatchers && val === ANY_NUMBER) {
      assert.strictEqual(typeof actual[key], 'number', `Expected ${key} to be a number but got ${typeof actual[key]}`)
    } else if (useMatchers && val === ANY_VALUE) {
      assert.notStrictEqual(actual[key], undefined, `Expected ${key} to be present but it was undefined`)
    } else if (val !== null && typeof val === 'object') {
      assertObjectContainsImpl(actual[key], val, msg, useMatchers)
    } else {
      assert.strictEqual(actual[key], expected[key], msg)
    }
  }
}

// Main assertObjectContains: tries partialDeepStrictEqual or strict first, falls back to matchers
const assertObjectContains = function assertObjectContains (actual, expected, msg) {
  // @ts-expect-error assert.partialDeepStrictEqual does not exist on older Node.js versions
  // eslint-disable-next-line n/no-unsupported-features/node-builtins
  const assertionFn = assert.partialDeepStrictEqual ||
    ((actual, expected, msg) => assertObjectContainsImpl(actual, expected, msg, false))

  try {
    assertionFn(actual, expected, msg)
  } catch (error) {
    // First attempt failed, retry with matcher support
    try {
      assertObjectContainsImpl(actual, expected, msg, true)
    } catch {
      // eslint-disable-next-line no-console
      console.error(error)

      throw new assert.AssertionError({
        actual,
        expected,
        operator: 'partialDeepStrictEqual',
      })
    }
  }
}

/**
 * @param {string} actual
 * @param {string} [msg]
 */
function assertUUID (actual, msg = 'not a valid UUID') {
  assert.match(actual, /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/, msg)
}

/**
 * Recursively `Object.freeze` an object plus everything reachable from it. Use
 * in tests when an instrumentation contract says "we won't mutate this": any
 * accidental write to the value or its nested structures throws synchronously
 * under strict mode, so the test fails at the offending assignment instead of
 * far downstream via deep-equality.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze (value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
    return value
  }
  Object.freeze(value)
  for (const key of Reflect.ownKeys(value)) {
    deepFreeze(value[key])
  }
  return value
}

const mochaFilterByRootSuite = new WeakMap()
const abortedRootSuites = new WeakSet()
let isMochaRunnerTracked = false

function trackMochaRunner () {
  if (isMochaRunnerTracked) return
  isMochaRunnerTracked = true

  let Mocha
  try {
    Mocha = require('mocha')
  } catch {
    return
  }

  const Runner = Mocha?.Runner
  if (typeof Runner?.prototype?.grep === 'function') {
    const originalGrep = Runner.prototype.grep
    Runner.prototype.grep = function (re, invert) {
      if (this.suite) {
        mochaFilterByRootSuite.set(this.suite, {
          grep: re,
          invert: Boolean(invert),
        })
      }
      return originalGrep.apply(this, arguments)
    }
  }

  if (typeof Runner?.prototype?.abort === 'function') {
    const originalAbort = Runner.prototype.abort
    Runner.prototype.abort = function () {
      const rootSuite = getRootSuite(this.suite)
      if (rootSuite) {
        abortedRootSuites.add(rootSuite)
      }
      return originalAbort.apply(this, arguments)
    }
  }

  if (typeof Runner?.prototype?.run === 'function') {
    const originalRun = Runner.prototype.run
    Runner.prototype.run = function () {
      if (!this._abort) {
        const rootSuite = getRootSuite(this.suite)
        if (rootSuite) {
          abortedRootSuites.delete(rootSuite)
        }
      }
      return originalRun.apply(this, arguments)
    }
  }
}

/**
 * @param {import('mocha').Suite | undefined} suite
 */
function getRootSuite (suite) {
  let root = suite
  while (root?.parent) {
    root = root.parent
  }
  return root
}

/**
 * @param {import('mocha').Suite | undefined} suite
 */
function isSuiteBailing (suite) {
  return typeof suite?.bail === 'function' && suite.bail()
}

/**
 * @param {import('mocha').Test & { _ddIsDisabled?: boolean, _ddIsAttemptToFix?: boolean }} test
 * @param {import('mocha').Suite | undefined} rootSuite
 */
function isTestSelectedByMocha (test, rootSuite) {
  if (test._ddIsDisabled && !test._ddIsAttemptToFix) {
    return false
  }
  if (typeof test.isPending === 'function' ? test.isPending() : test.pending) {
    return false
  }
  const filter = mochaFilterByRootSuite.get(rootSuite)
  if (!filter?.grep || typeof test.fullTitle !== 'function') return true
  if (filter.grep.global || filter.grep.sticky) {
    // Let Mocha evaluate stateful patterns in its own test order without mutating lastIndex.
    return false
  }
  const matched = filter.grep.test(test.fullTitle())
  return filter.invert ? !matched : matched
}

/**
 * Wraps Mocha's `it` so that all tests in the same suite start concurrently
 * when the first body executes (i.e. after `before()` hooks). Each subsequent
 * body returns its already-in-flight promise, giving Mocha individual named
 * pass/fail results while the subprocesses run in parallel.
 *
 * Tests are grouped by Mocha suite automatically, so a single instance can be
 * shared across multiple `context()` blocks — each suite's tests run in
 * parallel with each other while suites themselves remain sequential.
 *
 * If Mocha retries a test whose promise already settled, only that scenario's
 * function is restarted.
 *
 * When `withReceiver: true` is set, each test function receives
 * `(receiver, run)` arguments automatically — see `withReceiver` for details.
 *
 * @param {import('mocha').TestFunction} mochaIt
 * @param {{
 *   concurrency?: number,
 *   withReceiver?: boolean,
 *   shard?: { index: number, count: number }
 * }} [options]
 * @returns {(
 *   name: string,
 *   fn: (...args: unknown[]) => Promise<void>,
 *   opts?: { retries?: number }
 * ) => import('mocha').Test}
 */
function createParallelIt (
  mochaIt,
  { concurrency = 2, withReceiver: useReceiver = false, shard } = {}
) {
  trackMochaRunner()

  // Keyed by Mocha Suite object; populated lazily on first run within each suite.
  const suiteStates = new Map()
  const shardStatesBySuite = new Map()
  const entriesByTest = new Map()
  let nextShardBatch = 0

  function getState (suite) {
    if (!suiteStates.has(suite)) {
      suiteStates.set(suite, {
        suite,
        launched: false,
        closed: false,
        active: 0,
        activeEntries: new Set(),
        bailPausedEntries: new Set(),
        waiting: [],
        cleanupErrors: new Set(),
        hooksRegistered: false,
      })
    }
    return suiteStates.get(suite)
  }

  function isTerminalBailFailure (entry, state) {
    if (!entry.observed || !isSuiteBailing(state.suite)) return false
    const configuredRetries = typeof entry.test?.retries === 'function' ? entry.test.retries() : 0
    const maxRetries = Math.max(0, configuredRetries, entry.optsRetries ?? 0)
    return entry.retryCount >= maxRetries
  }

  function recordBailFailure (entry, state) {
    if (!isSuiteBailing(state.suite)) return
    if (isTerminalBailFailure(entry, state)) {
      state.closed = true
    } else if (!entry.observed) {
      state.bailPausedEntries.add(entry)
    }
  }

  function isTimeoutExpanded (previousTimeoutMs, nextTimeoutMs) {
    if (previousTimeoutMs === nextTimeoutMs) return false
    if (nextTimeoutMs === 0) return previousTimeoutMs > 0
    return previousTimeoutMs > 0 && nextTimeoutMs > previousTimeoutMs
  }

  function startNow (entry, state, resolve, reject) {
    const runToken = {}
    entry.runToken = runToken
    entry.done = false
    entry.rejected = false
    entry.timedOut = false
    entry.armWaitTimeout = null
    state.active++
    state.activeEntries.add(entry)

    const controller = new AbortController()
    let settled = false
    let timeoutId
    let cleanupFn

    const finish = (isError, value) => {
      if (settled) return
      settled = true
      if (timeoutId) {
        clearTimeout(timeoutId)
        timeoutId = undefined
      }
      if (entry.runToken === runToken) {
        entry.abort = null
        entry.updateTimeout = null
        entry.done = true
        if (isError) entry.rejected = true
      }
      state.activeEntries.delete(entry)
      state.active--
      if (isError) {
        reject(value)
        if (!controller.signal.aborted) {
          recordBailFailure(entry, state)
        }
        // Give Mocha a chance to enqueue a retry before another scenario
        // consumes the freed slot. A terminal failure resumes the queue on
        // the next turn without delaying successful scenarios.
        if (!state.closed) {
          setImmediate(() => flush(state))
        }
      } else {
        flush(state)
        resolve(value)
      }
    }

    const abortRun = (reason) => {
      if (entry.runToken === runToken && entry.abortPromise) {
        return entry.abortPromise
      }
      if (settled) return Promise.resolve()
      if (timeoutId) {
        clearTimeout(timeoutId)
        timeoutId = undefined
      }
      recordBailFailure(entry, state)
      const timeoutError = reason || new Error(`Timeout of ${entry.timeoutMs}ms exceeded.`)
      if (!controller.signal.aborted) {
        controller.abort(timeoutError)
      }
      const abortPromise = (cleanupFn
        ? Promise.resolve().then(() => cleanupFn()).catch((err) => {
          state.cleanupErrors.add(err || new Error('Parallel scenario cleanup failed'))
        })
        : Promise.resolve()
      ).then(() => finish(true, timeoutError))
        .finally(() => {
          if (entry.runToken === runToken && entry.abortPromise === abortPromise) {
            entry.abortPromise = null
          }
        })
      if (entry.runToken === runToken) {
        entry.abortPromise = abortPromise
      }
      return abortPromise
    }

    const armRunTimeout = () => {
      if (timeoutId) {
        clearTimeout(timeoutId)
        timeoutId = undefined
      }
      if (settled || controller.signal.aborted || entry.timeoutMs <= 0) return
      const activeTimeoutMs = entry.timeoutMs
      timeoutId = setTimeout(() => {
        if (entry.runToken === runToken) {
          entry.timedOut = true
        }
        abortRun(new Error(`Timeout of ${activeTimeoutMs}ms exceeded.`))
      }, activeTimeoutMs)
    }

    entry.abort = abortRun
    entry.abortPromise = null
    entry.updateTimeout = (nextTimeoutMs) => {
      if (entry.runToken !== runToken || entry.timeoutMs === nextTimeoutMs) return
      entry.timeoutMs = nextTimeoutMs
      armRunTimeout()
    }

    armRunTimeout()

    Promise.resolve()
      .then(() => entry.fn(controller.signal, (fn) => { cleanupFn = fn }))
      .then(
        (val) => {
          if (!controller.signal.aborted) finish(false, val)
        },
        (err) => {
          if (!controller.signal.aborted) finish(true, err)
        }
      )
  }

  function flush (state) {
    if (state.closed) return
    const isRootAborted = abortedRootSuites.has(getRootSuite(state.suite))
    while (state.waiting.length > 0 && state.active < concurrency) {
      let nextIndex = 0
      if (isRootAborted || state.bailPausedEntries.size > 0) {
        nextIndex = state.waiting.findIndex(({ entry, priority }) => entry.observed || priority)
        if (nextIndex === -1) break
      }
      const [{ entry, resolve, reject, clearWaitTimeout }] = state.waiting.splice(nextIndex, 1)
      clearWaitTimeout()
      startNow(entry, state, resolve, reject)
    }
  }

  function schedule (entry, state, priority = false, allowAborted = false) {
    state.bailPausedEntries.delete(entry)
    const isRootAborted = abortedRootSuites.has(getRootSuite(state.suite))
    if (state.closed || (isRootAborted && !allowAborted)) {
      const bailError = new Error('Suite aborted before scenario started')
      entry.abort = null
      entry.abortPromise = null
      entry.armWaitTimeout = null
      entry.updateTimeout = null
      entry.done = true
      entry.rejected = true
      entry.timedOut = false
      entry.promise = Promise.reject(bailError)
      entry.promise.catch(() => {})
      return
    }
    entry.done = false
    entry.rejected = false
    entry.timedOut = false
    entry.abort = null
    entry.abortPromise = null
    entry.armWaitTimeout = null
    entry.updateTimeout = null
    entry.promise = new Promise((resolve, reject) => {
      if (state.active < concurrency) {
        startNow(entry, state, resolve, reject)
      } else {
        let waitTimeoutId
        const clearWaitTimeout = () => {
          if (waitTimeoutId) {
            clearTimeout(waitTimeoutId)
            waitTimeoutId = undefined
          }
        }
        const queued = { entry, resolve, reject, clearWaitTimeout, priority }
        const abortQueued = (reason) => {
          clearWaitTimeout()
          const index = state.waiting.indexOf(queued)
          if (index !== -1) {
            state.waiting.splice(index, 1)
          }
          if (entry.abort === abortQueued) {
            entry.abort = null
            entry.armWaitTimeout = null
            entry.updateTimeout = null
            entry.done = true
            entry.rejected = true
            recordBailFailure(entry, state)
            reject(reason || new Error(`Timeout of ${entry.timeoutMs}ms exceeded.`))
          }
          return Promise.resolve()
        }
        const armWaitTimeout = () => {
          clearWaitTimeout()
          if (entry.abort !== abortQueued || entry.timeoutMs <= 0) return
          const activeTimeoutMs = entry.timeoutMs
          waitTimeoutId = setTimeout(() => {
            abortQueued(new Error(`Timeout of ${activeTimeoutMs}ms exceeded.`))
          }, activeTimeoutMs)
        }
        entry.abort = abortQueued
        entry.armWaitTimeout = armWaitTimeout
        entry.updateTimeout = (nextTimeoutMs) => {
          if (entry.abort !== abortQueued || entry.timeoutMs === nextTimeoutMs) return
          entry.timeoutMs = nextTimeoutMs
          if (waitTimeoutId) {
            armWaitTimeout()
          }
        }
        if (priority) state.waiting.unshift(queued)
        else state.waiting.push(queued)
      }
    })
    // Suppress unhandled-rejection until Mocha attaches its own handler via
    // `return entry.promise`. The original promise still rejects for Mocha.
    entry.promise.catch(() => {})
  }

  function ensureCleanup (entry, reason) {
    if (entry.abortPromise) return entry.abortPromise
    if (!entry.done && entry.abort) return entry.abort(reason)
    return null
  }

  function extendCleanupTimeout (ctx) {
    const currentTimeout = ctx.timeout()
    if (currentTimeout > 0) {
      ctx.timeout(Math.max(currentTimeout, defaultStopProcTimeoutMs * 2 + 1_000))
    }
  }

  async function abortSuite (state, reason) {
    state.closed = true
    state.bailPausedEntries.clear()
    const queued = state.waiting.splice(0)
    for (const { entry, reject, clearWaitTimeout } of queued) {
      clearWaitTimeout()
      entry.abort = null
      entry.armWaitTimeout = null
      entry.updateTimeout = null
      entry.done = true
      entry.rejected = true
      reject(reason)
    }
    const cleanups = []
    for (const activeEntry of Array.from(state.activeEntries)) {
      const pending = ensureCleanup(activeEntry, reason)
      if (pending) cleanups.push(pending)
    }
    if (cleanups.length > 0) {
      await Promise.allSettled(cleanups)
    }
  }

  return function it (name, fn, opts = {}) {
    const wrappedFn = useReceiver ? withReceiver(fn) : fn
    const entry = {
      name,
      fn: wrappedFn,
      test: null,
      promise: null,
      done: false,
      observed: false,
      rejected: false,
      timedOut: false,
      retryCount: 0,
      optsRetries: opts.retries,
      timeoutMs: 0,
      abort: null,
      abortPromise: null,
      armWaitTimeout: null,
      updateTimeout: null,
      runToken: null,
    }

    const test = mochaIt(name, function () {
      if (opts.retries !== undefined) {
        this.retries(opts.retries)
      }
      const currentTest = this.test
      const newRunnable = entry.test !== currentTest
      entry.test = currentTest
      entriesByTest.set(currentTest, entry)
      const suite = currentTest.parent
      const state = getState(suite)
      const currentRetry = typeof currentTest.currentRetry === 'function'
        ? currentTest.currentRetry()
        : 0
      const currentTimeoutMs = typeof currentTest.timeout === 'function'
        ? currentTest.timeout()
        : 0

      const rootSuite = getRootSuite(suite)
      const isRootAborted = abortedRootSuites.has(rootSuite)
      const isRetry = entry.observed &&
        (newRunnable || currentRetry > entry.retryCount || (entry.done && entry.rejected))
      const timedOutBeforeObservation = !entry.observed &&
        entry.timedOut &&
        isTimeoutExpanded(entry.timeoutMs, currentTimeoutMs)

      if (!state.launched) {
        state.launched = true
        for (const suiteTest of suite.tests) {
          const registeredEntry = entriesByTest.get(suiteTest)
          if (!registeredEntry || registeredEntry.promise) continue
          const isCurrent = suiteTest === currentTest
          if (!isCurrent && (isRootAborted || !isTestSelectedByMocha(suiteTest, rootSuite))) {
            continue
          }
          registeredEntry.timeoutMs = typeof suiteTest.timeout === 'function'
            ? suiteTest.timeout()
            : 0
          schedule(registeredEntry, state, false, isCurrent)
        }
      } else if (isRetry || timedOutBeforeObservation) {
        // Run each retry runnable (including Test Optimization clones with the same currentRetry())
        // and restart prefetched scenarios that hit a stale timeout before beforeEach raised/disabled it.
        entry.retryCount = currentRetry
        entry.timeoutMs = currentTimeoutMs
        const pendingCleanup = ensureCleanup(entry)
        if (pendingCleanup) {
          entry.promise = pendingCleanup.then(() => {
            schedule(entry, state, true, true)
            entry.armWaitTimeout?.()
            return entry.promise
          })
          entry.promise.catch(() => {})
        } else {
          schedule(entry, state, true, true)
        }
      } else if (!entry.promise) {
        entry.timeoutMs = currentTimeoutMs
        schedule(entry, state, false, true)
      } else if (entry.timeoutMs !== currentTimeoutMs) {
        if (entry.updateTimeout) {
          entry.updateTimeout(currentTimeoutMs)
        } else {
          entry.timeoutMs = currentTimeoutMs
        }
      }
      entry.observed = true
      let shouldFlush = isRootAborted
      if (state.bailPausedEntries.size > 0) {
        const currentIndex = suite.tests.indexOf(currentTest)
        for (const pausedEntry of Array.from(state.bailPausedEntries)) {
          const pausedIndex = suite.tests.indexOf(pausedEntry.test)
          if (pausedIndex !== -1 && currentIndex !== -1 && pausedIndex < currentIndex) {
            state.bailPausedEntries.delete(pausedEntry)
            shouldFlush = true
          }
        }
      }
      if (shouldFlush) {
        flush(state)
      }
      entry.armWaitTimeout?.()
      // If done && !rejected: already passed, return resolved promise
      // If !done: still running or queued, return pending promise
      return entry.promise
    })

    // Keep the same scenarios together that would share a suite's concurrency
    // pool without sharding, since some integration fixtures share a sandbox.
    const suite = test.parent
    const shardState = shardStatesBySuite.get(suite) || { testCount: 0, assignedShard: 0 }
    if (shardState.testCount % concurrency === 0) {
      shardState.assignedShard = nextShardBatch++ % (shard?.count || 1)
    }
    shardState.testCount++
    shardStatesBySuite.set(suite, shardState)
    const { assignedShard } = shardState
    if (shard && assignedShard !== shard.index) {
      test.pending = true
      return test
    }

    const state = getState(suite)
    if (!state.hooksRegistered) {
      state.hooksRegistered = true
      if (typeof suite?.afterEach === 'function') {
        suite.afterEach('cleanup parallel scenario', async function () {
          const testEntry = entriesByTest.get(this.currentTest)
          const isAborted = abortedRootSuites.has(getRootSuite(suite))
          const testState = this.currentTest?.state
          const shouldBail = testState === 'failed' && isSuiteBailing(suite)
          const shouldStopSuite = shouldBail || isAborted
          const isSettledInMocha = testState === 'passed' || testState === 'failed'
          if (shouldStopSuite) state.closed = true
          const pendingCleanup = testEntry ? ensureCleanup(testEntry) : null
          if (!pendingCleanup && !shouldStopSuite) {
            if (isSettledInMocha && testEntry && state.bailPausedEntries.delete(testEntry)) {
              flush(state)
            }
            return
          }
          extendCleanupTimeout(this)
          if (pendingCleanup) {
            await pendingCleanup
          }
          if (shouldStopSuite) {
            await abortSuite(state, new Error(isAborted ? 'Mocha aborted' : 'Mocha bailed'))
          } else if (isSettledInMocha && testEntry && state.bailPausedEntries.delete(testEntry)) {
            flush(state)
          }
        })
      }
      if (typeof suite?.afterAll === 'function') {
        const drainHook = suite.afterAll('drain remaining parallel scenarios', async function () {
          if (state.waiting.length === 0 && state.activeEntries.size === 0) return
          extendCleanupTimeout(this)
          await abortSuite(state, new Error('Suite ended before scenario completed'))
        })
        // Run before any suite-level after() hooks registered earlier (such as useSandbox)
        // so active subprocesses stop before shared fixtures are removed.
        if (Array.isArray(suite._afterAll)) {
          const idx = suite._afterAll.lastIndexOf(drainHook)
          if (idx > 0) {
            suite._afterAll.splice(idx, 1)
            suite._afterAll.unshift(drainHook)
          }
        }
        suite.afterAll('report parallel scenario cleanup errors', function () {
          if (state.cleanupErrors.size === 0) return
          const errors = Array.from(state.cleanupErrors)
          state.cleanupErrors.clear()
          if (errors.length === 1) throw errors[0]
          throw new AggregateError(errors, `${errors.length} parallel scenario cleanups failed`)
        })
      }
    }

    entry.test = test
    entriesByTest.set(test, entry)
    return test
  }
}

/**
 * Wraps a test body with FakeCiVisIntake lifecycle management. Starts a
 * receiver before the test, passes it (and an optional `run` shell helper that
 * auto-kills on cleanup) to `fn`, then stops the receiver in a finally block.
 *
 * @param {(
 *   receiver: FakeCiVisIntake,
 *   run: ((cmd: string, opts?: object) => import('child_process').ChildProcess) &
 *     { stop: () => Promise<void>, onCleanup: (fn: () => unknown) => void }
 * ) => Promise<void>} fn
 * @returns {() => Promise<void>}
 */
function withReceiver (fn) {
  return async function (...args) {
    const signal = args[0] instanceof AbortSignal ? args[0] : undefined
    const registerCleanup = typeof args[1] === 'function' ? args[1] : undefined
    const receiver = new FakeCiVisIntake()
    let receiverStarted = false
    let startPromise
    const activeProcs = new Set()
    const extraCleanups = []
    let lastProc
    let cleanupPromise
    let cleanupFinished = false

    const run = (cmd, opts) => {
      if (signal?.aborted) {
        throw signal.reason || new Error('Test scenario timed out')
      }
      const proc = execInProcessGroup(cmd, opts)
      lastProc = proc
      activeProcs.add(proc)
      proc.once('close', () => { activeProcs.delete(proc) })
      return proc
    }

    async function stopLastProcess () {
      await stopProc(lastProc)
    }
    run.stop = stopLastProcess

    /**
     * Registers scenario teardown to drain during cleanup, including on
     * timeout/abort before `createParallelIt` releases the scenario slot.
     *
     * @param {() => unknown} cleanupFn
     */
    function addCleanup (cleanupFn) {
      if (typeof cleanupFn !== 'function') return
      if (cleanupFinished) {
        Promise.resolve().then(cleanupFn).catch(() => {})
        return
      }
      extraCleanups.push(cleanupFn)
    }
    run.onCleanup = addCleanup

    function cleanup () {
      if (!cleanupPromise) {
        const cancelReason = signal?.reason instanceof Error
          ? signal.reason
          : new Error('Test scenario cleaned up')
        receiver.cancelPendingWaits(cancelReason)
        cleanupPromise = (async () => {
          let firstError
          const recordError = (error) => {
            if (firstError === undefined) firstError = error
          }
          const procs = Array.from(activeProcs)
          activeProcs.clear()
          if (lastProc && !procs.includes(lastProc)) {
            procs.push(lastProc)
          }
          try {
            const results = await Promise.allSettled(procs.map(proc => stopProc(proc)))
            const failedStop = results.find(result => result.status === 'rejected')
            if (failedStop) recordError(failedStop.reason)
          } finally {
            try {
              await startPromise?.catch(() => {})
              if (receiverStarted) {
                await receiver.stop()
              } else {
                receiver.cancelPendingWaits(cancelReason)
              }
            } catch (error) {
              recordError(error)
            }
            while (extraCleanups.length > 0) {
              const fnToRun = extraCleanups.pop()
              try {
                await fnToRun()
              } catch (error) {
                recordError(error)
              }
            }
            cleanupFinished = true
          }
          if (firstError !== undefined) throw firstError
        })()
      }
      return cleanupPromise
    }

    registerCleanup?.(cleanup)

    let onAbort
    let abortPromise
    if (signal) {
      abortPromise = new Promise((_resolve, reject) => {
        onAbort = () => {
          reject(signal.reason || new Error('Test scenario timed out'))
        }
        if (signal.aborted) {
          onAbort()
        } else {
          signal.addEventListener('abort', onAbort, { once: true })
        }
      })
      abortPromise.catch(() => {})
    }

    try {
      startPromise = receiver.start().then(() => {
        receiverStarted = true
      })
      await startPromise
      if (signal?.aborted) {
        throw signal.reason || new Error('Test scenario timed out')
      }
      if (abortPromise) {
        const bodyPromise = Promise.resolve().then(() => fn(receiver, run))
        // Suppress late rejection if the body fails after timeout has already settled the race.
        bodyPromise.catch(() => {})
        await Promise.race([bodyPromise, abortPromise])
      } else {
        await fn(receiver, run)
      }
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort)
      }
      await cleanup()
    }
  }
}

module.exports = {
  ANY_NUMBER,
  ANY_STRING,
  ANY_VALUE,
  FakeAgent,
  hookFile,
  assertOutputMatchesInOrder,
  assertObjectContains,
  assertUUID,
  deepFreeze,
  execInProcessGroup,
  stopProc,
  stopCiVisTestEnv,
  spawnProc,
  spawnProcAndExpectExit,
  telemetryForwarder,
  assertTelemetryPoints,
  runAndCheckWithTelemetry,
  curl,
  curlAndAssertMessage,
  getCiVisAgentlessConfig,
  getCiVisEvpProxyConfig,
  checkSpansForServiceName,
  spawnPluginIntegrationTestProc,
  spawnPluginIntegrationTestProcAndExpectExit,
  useEnv,
  setShouldKill,
  installPlaywrightChromium,
  sandboxCwd,
  useSandbox,
  varySandbox,
  warmCypressBinary,
  createParallelIt,
  withReceiver,
}
