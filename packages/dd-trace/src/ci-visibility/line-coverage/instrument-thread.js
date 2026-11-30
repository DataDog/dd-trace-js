'use strict'

// Where a thread starts that instruments code for line coverage for the thread that started it (see
// instrument-pool.js). It loads only instrument-source.js and the modules that instrument code.

const { parentPort, workerData } = require('node:worker_threads')

const {
  configure,
  getInstrumentedCodeKey,
  instrumentRequestedCode,
  instrumentSource,
  setRoot,
} = require('./instrument-source')

configure({
  debug: (format, ...args) => parentPort.postMessage({ debug: [format, ...args] }),
  nativeLibraryPath: workerData.nativeLibraryPath,
})

setRoot(workerData.root)
const key = getInstrumentedCodeKey(workerData.cacheDirectory)
if (key !== workerData.key) {
  // The modules it instruments would carry other keys than the same modules instrumented elsewhere in the run.
  throw new Error(`A thread would key instrumented modules by ${key}, its parent by ${workerData.key}`)
}

parentPort.on('message', ({ id, code, filename, root, isModule, sourceMap, cacheDirectory, requestedKey }) => {
  // A request of a child process names the entry it locked, and the request beside the entry holds the code.
  if (requestedKey !== undefined) {
    parentPort.postMessage({ id, written: instrumentRequestedCode(cacheDirectory, requestedKey) })
    return
  }
  setRoot(root)
  const instrumented = instrumentSource(code, filename, { isModule, sourceMap, cacheDirectory })
  parentPort.postMessage({ id, code: instrumented === code ? undefined : instrumented })
})
