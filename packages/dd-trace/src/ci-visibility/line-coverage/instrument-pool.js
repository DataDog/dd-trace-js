'use strict'

// Instruments code for line coverage in worker threads, for a process that instruments the modules of a run for
// the processes that run them, like Vitest's main process, or a Jest main process for the code its test workers ask
// for (see instrument-requests.js). There, instrumenting one module after another holds up every test worker that
// waits for a module.
//
// A module goes to a thread only when its instrumented code is the same whichever thread instruments it: with a
// cache directory, the key of a module is a hash of everything its instrumented code depends on, and each thread
// checks when it starts that it computes keys as this thread does. When a thread cannot start or fails, this thread
// instruments everything from then on, including what the threads had not returned.

const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { Worker } = require('node:worker_threads')

const { getEnvironmentVariable, getEnvironmentVariables } = require('../../config/helper')
const log = require('../../log')
const { availableParallelism } = require('../../profiling/libuv-size')
const {
  getInstrumentedCodeKey,
  getRootPrefix,
  instrumentSource,
  releaseRequestedCode,
} = require('./instrument-source')

// Each thread costs tens of milliseconds of CPU time to start, and a run instruments a few hundred modules at most:
// a third or fourth thread adds CPU time without shortening the run.
const MAX_THREADS = 2

/**
 * @typedef {{ worker: Worker, pending: number }} Thread
 * @typedef {{ isModule?: boolean, sourceMap?: object, cacheDirectory?: string }} ThreadOptions
 * @typedef {{ id?: number, code?: string, written?: boolean, debug?: [string, ...unknown[]] }} ThreadMessage
 * @typedef {{
 *   resolve: (value: unknown) => void,
 *   answer: (message: ThreadMessage) => unknown,
 *   answerHere: () => unknown
 * }} Request what a thread was asked: how to read its answer, and how this thread answers when no thread does
 */

/** @type {Thread[] | undefined} undefined before the threads start, empty when no thread instruments code */
let threads

/** @type {Map<number, Request>} what the threads have not returned yet */
const requests = new Map()
let nextRequestId = 0

/**
 * Starts the threads ahead of the first module, when threads can instrument code as this thread does. They
 * instrument modules for the root setRoot was last called with.
 *
 * @param {string | undefined} cacheDirectory the directory instrumented code is kept in
 */
function startInstrumentThreads (cacheDirectory) {
  if (threads !== undefined) return
  threads = []
  // Without a cache, each thread would number its modules from zero.
  const key = getInstrumentedCodeKey(cacheDirectory)
  const count = key === null ? 0 : getThreadCount()
  if (count < 1) return
  // The tracer's preloads would start a tracer in every thread.
  const env = getEnvironmentVariables()
  delete env.NODE_OPTIONS
  const workerData = {
    root: getRootPrefix(),
    cacheDirectory,
    key,
    nativeLibraryPath: getEnvironmentVariable('NAPI_RS_NATIVE_LIBRARY_PATH'),
  }
  const filename = join(__dirname, 'instrument-thread.js')
  for (let i = 0; i < count; i++) {
    let worker
    try {
      worker = new Worker(filename, { env, execArgv: [], workerData })
    } catch (error) {
      stopThreads(error.message)
      return
    }
    const thread = { worker, pending: 0 }
    worker.on('message', message => onMessage(thread, message))
    worker.once('error', error => stopThreads(error.message))
    worker.once('exit', exitCode => stopThreads(`a thread exited with code ${exitCode}`))
    // A thread keeps the process alive only while it instruments code for it.
    worker.unref?.()
    threads.push(thread)
  }
}

/**
 * Like instrumentSource, but another thread may instrument the code.
 *
 * @param {string} code
 * @param {string} filename
 * @param {ThreadOptions} options
 * @returns {string | Promise<string>} the instrumented code, or `code` when it cannot be instrumented; a promise of
 *   it when a thread instruments it
 */
function instrumentSourceInThreads (code, filename, options) {
  startInstrumentThreads(options.cacheDirectory)
  if (threads.length === 0 || options.cacheDirectory === undefined) return instrumentSource(code, filename, options)
  const { isModule, sourceMap, cacheDirectory } = options
  const message = { code, filename, root: getRootPrefix(), isModule, sourceMap, cacheDirectory }
  return askThread(message, {
    answer: reply => reply.code ?? code,
    answerHere: () => instrumentSource(code, filename, options),
  })
}

/**
 * Has a thread instrument the code that a child process asked for in the cache entry `key` (see
 * instrumentRequestedCode), when threads instrument code.
 *
 * @param {string} cacheDirectory
 * @param {string} key
 * @returns {Promise<boolean> | undefined} whether the entry was written; undefined when no thread instruments code,
 *   and the entry is released for the child
 */
function instrumentRequestInThreads (cacheDirectory, key) {
  if (threads === undefined || threads.length === 0) {
    releaseRequestedCode(cacheDirectory, key)
    return
  }
  return askThread({ cacheDirectory, requestedKey: key }, {
    answer: reply => reply.written === true,
    answerHere: () => {
      releaseRequestedCode(cacheDirectory, key)
      return false
    },
  })
}

/**
 * Sends `message` to the thread with the fewest requests pending.
 *
 * @template T
 * @param {{ filename?: string, requestedKey?: string }} message
 * @param {{ answer: (reply: ThreadMessage) => T, answerHere: () => T }} request
 * @returns {Promise<T>}
 */
function askThread (message, { answer, answerHere }) {
  let thread = threads[0]
  for (let i = 1; i < threads.length; i++) {
    if (threads[i].pending < thread.pending) thread = threads[i]
  }
  const id = nextRequestId++
  return new Promise(resolve => {
    try {
      thread.worker.postMessage({ id, ...message })
    } catch (error) {
      // A source map that cannot be copied to another thread, for one.
      const name = message.filename ?? message.requestedKey
      log.debug('Line coverage could not send %s to a thread: %s', name, error.message)
      resolve(answerHere())
      return
    }
    requests.set(id, { resolve, answer, answerHere })
    if (thread.pending++ === 0) thread.worker.ref?.()
  })
}

/**
 * @param {Thread} thread
 * @param {ThreadMessage} message
 */
function onMessage (thread, message) {
  if (message.debug !== undefined) {
    log.debug(...message.debug)
    return
  }
  const request = requests.get(message.id)
  // This thread instruments again what the threads had not returned when they stopped.
  if (request === undefined) return
  requests.delete(message.id)
  if (--thread.pending === 0) thread.worker.unref?.()
  request.resolve(request.answer(message))
}

/**
 * Stops instrumenting code in threads, and instruments here what they had not returned.
 *
 * @param {string} reason
 */
function stopThreads (reason) {
  if (threads.length === 0) return
  log.debug('Line coverage instruments code in one thread from now on: %s', reason)
  for (const { worker } of threads) worker.terminate()
  threads = []
  const pending = [...requests.values()]
  requests.clear()
  for (const { resolve, answerHere } of pending) resolve(answerHere())
}

/** Whether threads instrument code, after startInstrumentThreads. */
function isInstrumentingInThreads () {
  return threads !== undefined && threads.length > 0
}

function getThreadCount () {
  const configured = getEnvironmentVariable('_DD_LINE_COVERAGE_INSTRUMENT_THREADS')
  if (configured !== undefined) return Math.floor(Number(configured)) || 0
  // This thread goes on serving the test workers.
  return Math.min(MAX_THREADS, getUsableCores() - 1)
}

/**
 * The cores this process may use: those its CPU affinity allows, and no more than the CPU time its cgroups allow.
 * Older libuv versions leave the cgroup quota out of availableParallelism.
 */
function getUsableCores () {
  return Math.max(1, Math.min(availableParallelism(), Math.floor(getCgroupCpuLimit())))
}

/**
 * How many cores' worth of CPU time the cgroups of this process allow on Linux: the smallest quota of its cgroup and
 * of the cgroups above it, from cgroup v2's `cpu.max` or cgroup v1's CFS quota. Infinity when no quota applies or
 * none can be read.
 */
function getCgroupCpuLimit () {
  let limit = Infinity
  if (process.platform !== 'linux') return limit
  let entries
  try {
    entries = readFileSync('/proc/self/cgroup', 'utf8').split('\n')
  } catch {
    return limit
  }
  for (const entry of entries) {
    // `<hierarchy>:<controllers>:<path>`, where cgroup v2 names no controllers.
    const first = entry.indexOf(':')
    const second = entry.indexOf(':', first + 1)
    if (first === -1 || second === -1) continue
    const controllers = entry.slice(first + 1, second)
    const isVersion2 = controllers === ''
    if (!isVersion2 && !controllers.split(',').includes('cpu')) continue
    const mount = isVersion2 ? '/sys/fs/cgroup' : '/sys/fs/cgroup/cpu'
    // In a container, the mount point can be the container's own cgroup, without the directories of the path.
    let path = entry.slice(second + 1)
    for (;;) {
      limit = Math.min(limit, readCpuQuota(mount + path, isVersion2))
      if (path.length <= 1) break
      path = path.slice(0, path.lastIndexOf('/'))
    }
  }
  return limit
}

/**
 * How many cores' worth of CPU time a cgroup's quota allows, Infinity without a quota.
 *
 * @param {string} directory the cgroup's directory
 * @param {boolean} isVersion2
 */
function readCpuQuota (directory, isVersion2) {
  try {
    let quota
    let period
    if (isVersion2) {
      [quota, period] = readFileSync(`${directory}/cpu.max`, 'utf8').split(' ')
    } else {
      quota = readFileSync(`${directory}/cpu.cfs_quota_us`, 'utf8')
      period = readFileSync(`${directory}/cpu.cfs_period_us`, 'utf8')
    }
    // `max` and -1 mean no quota.
    const cores = Number(quota) / Number(period)
    return cores > 0 ? cores : Infinity
  } catch {
    return Infinity
  }
}

module.exports = {
  instrumentRequestInThreads,
  instrumentSourceInThreads,
  isInstrumentingInThreads,
  startInstrumentThreads,
}
