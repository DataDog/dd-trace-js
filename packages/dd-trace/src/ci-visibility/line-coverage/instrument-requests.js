'use strict'

// Instruments code for line coverage in worker threads for the child processes of this process, as a Jest main
// process does for its test workers. A child that loads code that no process has instrumented yet asks for it (see
// askParentForCode in instrument-source.js): it locks the cache entry, leaves the request beside the entry, and adds
// the key of the entry to this process's request log in the cache directory. A thread here instruments the code into
// the entry, and releases the lock. One or two warm threads then instrument the modules of a run once each, where
// each child would load and warm up the instrumenter for its own share.
//
// A child instruments its code itself, as it does without this process, when this process keeps no request log in
// the cache directory, names another cache salt there, or leaves an entry unwritten.

const {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} = require('node:fs')
const { dirname } = require('node:path')

const { getEnvironmentVariable } = require('../../config/helper')
const log = require('../../log')
const {
  getInstrumentedCodeKey,
  getParserInUse,
  getRequestLogPath,
  getRequestParserPath,
  setRoot,
} = require('./instrument-source')
const { instrumentRequestInThreads, isInstrumentingInThreads, startInstrumentThreads } = require('./instrument-pool')

const hrtime = process.hrtime.bigint

/** A request names the key of a cache entry, a SHA-1 in hexadecimal. */
const REQUEST = /^[\da-f]{40}$/

/**
 * @typedef {{
 *   directory: string,
 *   path: string,
 *   parserPath: string,
 *   fd: number,
 *   offset: number,
 *   rest: string,
 *   watcher?: import('node:fs').FSWatcher
 * }} RequestLog a request log and how far it was read
 */

/** @type {RequestLog[]} */
let requestLogs = []

const stats = {
  requests: 0,
  written: 0,
  // Requests whose entry no thread wrote: the child instruments that code itself.
  notWritten: 0,
  answerNs: 0n,
  maxAnswerNs: 0n,
}

/**
 * Instruments, from now on, the code that the child processes of this process ask for in the cache directories.
 * Without threads to instrument code, the children instrument their code themselves.
 *
 * @param {string} root the repository whose files are instrumented
 * @param {string[]} cacheDirectories
 */
function serveInstrumentRequests (root, cacheDirectories) {
  if (requestLogs.length > 0 || cacheDirectories.length === 0) return
  setRoot(root)
  startInstrumentThreads(cacheDirectories[0])
  const salt = getInstrumentedCodeKey(cacheDirectories[0])
  for (const directory of cacheDirectories) {
    const path = getRequestLogPath(directory, process.pid)
    const parserPath = getRequestParserPath(directory, process.pid)
    if (salt === null || !isInstrumentingInThreads()) {
      // A log that an earlier process with the same id left would hold up the children.
      removeFiles(path, parserPath)
      continue
    }
    try {
      requestLogs.push(openRequestLog(directory, path, parserPath, salt))
    } catch (error) {
      log.debug('Line coverage could not take requests for %s: %s', directory, error.message)
      removeFiles(path, parserPath)
    }
  }
  if (requestLogs.length === 0) return
  process.once('exit', () => {
    for (const { path, parserPath } of requestLogs) removeFiles(path, parserPath)
    if (getEnvironmentVariable('_DD_LINE_COVERAGE_STATS')) {
      // eslint-disable-next-line no-console
      console.error('[line-coverage requests]', JSON.stringify({
        requests: stats.requests,
        written: stats.written,
        notWritten: stats.notWritten,
        answerMs: Number(stats.answerNs / 1000n) / 1000,
        maxAnswerMs: Number(stats.maxAnswerNs / 1000n) / 1000,
      }))
    }
  })
}

/**
 * @param {string} directory
 * @param {string} path
 * @param {string} parserPath
 * @param {string} salt
 * @returns {RequestLog}
 */
function openRequestLog (directory, path, parserPath, salt) {
  const header = `${salt}\n`
  const temporary = `${path}.${process.pid}`
  mkdirSync(dirname(path), { recursive: true })
  // The parser this thread loaded, as its threads load it. A child reads it only once this process has written code
  // it asked for, so after the log below exists.
  writeFileSync(parserPath, getParserInUse())
  // Children read the whole header or no log.
  writeFileSync(temporary, header)
  renameSync(temporary, path)
  const requestLog = { directory, path, parserPath, fd: openSync(path, 'r'), offset: header.length, rest: '' }
  try {
    requestLog.watcher = watch(path, () => readRequests(requestLog))
  } catch (error) {
    closeSync(requestLog.fd)
    throw error
  }
  requestLog.watcher.on('error', error => stopServing(error.message))
  requestLog.watcher.unref?.()
  // Requests that came before the watch started.
  readRequests(requestLog)
  return requestLog
}

/**
 * Hands the requests added to `requestLog` since it was last read to the threads.
 *
 * @param {RequestLog} requestLog
 */
function readRequests (requestLog) {
  let buffer
  let length
  try {
    const size = fstatSync(requestLog.fd).size
    if (size <= requestLog.offset) return
    buffer = Buffer.allocUnsafe(size - requestLog.offset)
    length = readSync(requestLog.fd, buffer, 0, buffer.length, requestLog.offset)
  } catch (error) {
    log.debug('Line coverage could not read %s: %s', requestLog.path, error.message)
    return
  }
  requestLog.offset += length
  const lines = (requestLog.rest + buffer.toString('latin1', 0, length)).split('\n')
  requestLog.rest = lines.pop()
  for (const key of lines) {
    if (REQUEST.test(key)) instrumentRequest(requestLog.directory, key)
  }
}

/**
 * @param {string} directory
 * @param {string} key
 */
function instrumentRequest (directory, key) {
  stats.requests++
  const start = hrtime()
  const written = instrumentRequestInThreads(directory, key)
  if (written === undefined) {
    stats.notWritten++
    stopServing('no thread instruments code')
    return
  }
  written.then(isWritten => {
    if (isWritten) {
      stats.written++
    } else {
      stats.notWritten++
      if (!isInstrumentingInThreads()) stopServing('the threads stopped')
    }
    const answerNs = hrtime() - start
    stats.answerNs += answerNs
    if (answerNs > stats.maxAnswerNs) stats.maxAnswerNs = answerNs
  })
}

/**
 * From now on, the children instrument their code themselves. The requests they made before are given back.
 *
 * @param {string} reason
 */
function stopServing (reason) {
  if (requestLogs.length === 0) return
  log.debug('Line coverage instruments no code for child processes from now on: %s', reason)
  const stopped = requestLogs
  requestLogs = []
  // A child that adds a request to a removed log instruments the code itself.
  for (const requestLog of stopped) {
    removeFiles(requestLog.path, requestLog.parserPath)
    requestLog.watcher?.close()
  }
  for (const requestLog of stopped) {
    readRequests(requestLog)
    try {
      closeSync(requestLog.fd)
    } catch {}
  }
}

/**
 * @param {...string} paths
 */
function removeFiles (...paths) {
  for (const path of paths) {
    try {
      rmSync(path, { force: true })
    } catch {}
  }
}

module.exports = { serveInstrumentRequests }
