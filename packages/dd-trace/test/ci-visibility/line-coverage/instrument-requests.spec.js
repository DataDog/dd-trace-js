'use strict'

const assert = require('node:assert/strict')
const { execFileSync, spawnSync } = require('node:child_process')
const { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')

const { afterEach, beforeEach, describe, it } = require('mocha')

const LINE_COVERAGE = path.join(__dirname, '../../../src/ci-visibility/line-coverage')
const INSTRUMENT_SOURCE = path.join(LINE_COVERAGE, 'instrument-source.js')
const INSTRUMENT_REQUESTS = path.join(LINE_COVERAGE, 'instrument-requests.js')
const FIXTURES = path.join(__dirname, 'fixtures')

const CACHE_NAME = 'dd-trace-line-coverage'

// Instruments compiler fixture modules in a fresh process, with the cache directory it is given: `all` of them, the
// `first`, `all` without a cache (`no-cache`), `all` without writing them to the cache (`uncached`, as a Jest worker
// instruments its test file in a cold run), or `all` after a module that cannot be parsed (`invalid`). With
// `gated`, it first instruments a module of its own through the cache, so that it has read its parent's request log,
// then prints `ready` and waits for a byte on its standard input. Prints the instrumented code of each module, the
// counts of the modules it was asked for, and the parser it reports.
const CHILD = `
  const fs = require('node:fs')
  const path = require('node:path')
  const { getParserInUse, instrumentSource, setRoot, stats } = require(${JSON.stringify(INSTRUMENT_SOURCE)})
  const [directory, which, gate] = process.argv.slice(1)
  const modules = []
  for (const fixture of ['compiled-exports.json', 'compiled-initialisers.json']) {
    const { compilers } = require(path.join(${JSON.stringify(FIXTURES)}, fixture))
    for (const [compiler, { modules: compiled }] of Object.entries(compilers)) {
      for (const [name, { code, map }] of Object.entries(compiled)) {
        const filename = '/repository/dist/' + [fixture, compiler, name.replace(/\\.ts$/, '.js')].join('/')
        modules.push({ filename, code: code.join('\\n'), map })
      }
    }
  }
  if (which === 'invalid') modules.unshift({ filename: '/repository/dist/invalid.js', code: 'export default (' })
  setRoot('/repository')
  const cacheDirectory = which === 'no-cache' ? undefined : directory
  const writeCache = which !== 'uncached'
  const instrument = ({ code, filename, map }) =>
    instrumentSource(code, filename, { sourceMap: map, cacheDirectory, writeCache })
  const COUNTS = ['files', 'failures', 'cacheHits', 'cacheWrites', 'cacheWaits', 'longWaits', 'instrumentedHere',
    'requests', 'requestHits', 'requestFallbacks', 'requestErrors']
  const counts = () => Object.fromEntries(COUNTS.map(name => [name, stats[name]]))
  if (gate === 'gated') {
    instrument({ code: 'exports.ready = true', filename: '/repository/ready.js' })
    process.stdout.write('ready\\n')
    for (;;) {
      try {
        fs.readSync(0, Buffer.alloc(1))
        break
      } catch (error) {
        if (error.code !== 'EAGAIN') throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1)
      }
    }
  }
  const before = counts()
  const outputs = which === 'first' ? [instrument(modules[0])] : modules.map(instrument)
  const after = counts()
  for (const name of COUNTS) after[name] -= before[name]
  const maxWaitMs = Number(stats.maxWaitNs) / 1e6
  process.stdout.write(JSON.stringify({ outputs, stats: after, maxWaitMs, parser: getParserInUse() }) + '\\n')
`

// Starts `count` gated children that instrument `which` modules, as a Jest main process starts its test workers.
// With `serve`, it instruments the code they ask for; with `not-serving`, it does not; with `stop`, it removes its
// request log once the children have read it, as when it stops instrumenting code; with `stale`, it first writes a
// request log and a parser name as an earlier process with the same id would have left them; with `unnamed`, it
// serves without the file that names its parser; with `misnamed`, it serves with a parser name it does not use.
// Prints each child's output, whether its request log is there once the children have exited, and its own parser.
const PARENT = `
  const { spawn } = require('node:child_process')
  const fs = require('node:fs')
  const path = require('node:path')
  const {
    getInstrumentedCodeKey,
    getParserInUse,
    getRequestLogPath,
    getRequestParserPath,
  } = require(${JSON.stringify(INSTRUMENT_SOURCE)})
  const { serveInstrumentRequests } = require(${JSON.stringify(INSTRUMENT_REQUESTS)})
  const [cacheDirectory, mode, count, which] = process.argv.slice(1)
  const log = getRequestLogPath(cacheDirectory, process.pid)
  const parserFile = getRequestParserPath(cacheDirectory, process.pid)
  if (mode === 'stale') {
    fs.mkdirSync(path.dirname(log), { recursive: true })
    fs.writeFileSync(log, getInstrumentedCodeKey(cacheDirectory) + '\\n')
    fs.writeFileSync(parserFile, 'meriyah')
  }
  if (mode !== 'not-serving') serveInstrumentRequests('/repository', [cacheDirectory])
  if (mode === 'unnamed') fs.rmSync(parserFile)
  if (mode === 'misnamed') fs.writeFileSync(parserFile, 'another parser')
  const children = Array.from({ length: Number(count) }, () => {
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(CHILD)}, cacheDirectory, which, 'gated'], {
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    let output = ''
    let onReady
    const ready = new Promise(resolve => { onReady = resolve })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      output += chunk
      if (output.startsWith('ready\\n')) onReady()
    })
    const result = new Promise(resolve => child.once('close', exitCode => {
      onReady()
      resolve({ exitCode, output })
    }))
    return { child, ready, result }
  })
  Promise.all(children.map(({ ready }) => ready)).then(() => {
    if (mode === 'stop') fs.rmSync(log)
    for (const { child } of children) child.stdin.end('1')
    return Promise.all(children.map(({ result }) => result))
  }).then(results => {
    process.stdout.write(JSON.stringify({ results, isLogKept: fs.existsSync(log), parser: getParserInUse() }) + '\\n')
  })
`

const MODULES = 19

describe('line coverage instrumenting for child processes', () => {
  /** @type {string[]} */
  let directories

  beforeEach(() => {
    directories = []
  })

  afterEach(() => {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true })
  })

  function makeDirectory () {
    const directory = mkdtempSync(path.join(tmpdir(), 'dd-line-coverage-requests-'))
    directories.push(directory)
    return directory
  }

  /**
   * @typedef {{
   *   files: number,
   *   failures: number,
   *   cacheHits: number,
   *   cacheWrites: number,
   *   cacheWaits: number,
   *   longWaits: number,
   *   instrumentedHere: number,
   *   requests: number,
   *   requestHits: number,
   *   requestFallbacks: number,
   *   requestErrors: number
   * }} ChildCounts
   * @typedef {{ outputs: string[], stats: ChildCounts, maxWaitMs: number, parser: string }} ChildRun
   * @typedef {{ requests: number, written: number, notWritten: number }} ServedCounts
   */

  /**
   * @param {string} output
   * @returns {ChildRun}
   */
  function parseRun (output) {
    return JSON.parse(output.trim().split('\n').pop())
  }

  /**
   * Instruments modules in a child of this process, which instruments no code for it.
   *
   * @param {string} directory
   * @param {'all' | 'first' | 'no-cache'} which
   * @returns {ChildRun}
   */
  function run (directory, which) {
    return parseRun(execFileSync(process.execPath, ['-e', CHILD, directory, which], { encoding: 'utf8' }))
  }

  /**
   * @param {string} directory
   * @param {'serve' | 'not-serving' | 'stop' | 'stale' | 'unnamed' | 'misnamed'} mode
   * @param {object} [options]
   * @param {number} [options.children]
   * @param {'all' | 'no-cache' | 'uncached' | 'invalid'} [options.which]
   * @param {number} [options.threads]
   * @returns {{
   *   runs: ChildRun[],
   *   isLogKept: boolean,
   *   served: ServedCounts | undefined,
   *   parentPid: number,
   *   parser: string
   * }}
   */
  function runParent (directory, mode, { children = 1, which = 'all', threads = 2 } = {}) {
    const { pid, status, stdout, stderr } = spawnSync(
      process.execPath,
      ['-e', PARENT, directory, mode, String(children), which],
      {
        encoding: 'utf8',
        env: { ...process.env, _DD_LINE_COVERAGE_INSTRUMENT_THREADS: String(threads), _DD_LINE_COVERAGE_STATS: '1' },
      }
    )
    assert.equal(status, 0, stderr)
    const { results, isLogKept, parser } = JSON.parse(stdout.trim().split('\n').pop())
    const runs = results.map(({ exitCode, output }) => {
      assert.equal(exitCode, 0)
      return parseRun(output)
    })
    const prefix = '[line-coverage requests] '
    const line = stderr.split('\n').find(line => line.startsWith(prefix))
    const served = line === undefined ? undefined : JSON.parse(line.slice(prefix.length))
    return { runs, isLogKept, served, parentPid: pid, parser }
  }

  /**
   * @param {string} directory
   * @param {number} pid
   */
  function requestLogPath (directory, pid) {
    return path.join(directory, CACHE_NAME, `requests-${pid}.log`)
  }

  /**
   * Writes the request log of a parent that instruments code for its children, with the cache salt it is given.
   * This process is that parent for the children that `run` starts.
   *
   * @param {string} directory
   * @param {string} salt
   */
  function writeRequestLog (directory, salt) {
    const log = requestLogPath(directory, process.pid)
    mkdirSync(path.dirname(log), { recursive: true })
    writeFileSync(log, `${salt}\n`)
    return log
  }

  /**
   * The cache salt of the processes that instrument code, from a process of its own.
   *
   * @param {string} directory
   */
  function getSalt (directory) {
    const script = `
      const { getInstrumentedCodeKey } = require(${JSON.stringify(INSTRUMENT_SOURCE)})
      process.stdout.write(getInstrumentedCodeKey(process.argv[1]))
    `
    return execFileSync(process.execPath, ['-e', script, directory], { encoding: 'utf8' })
  }

  /**
   * @param {string} directory
   * @param {string} key
   */
  function entryPath (directory, key) {
    return path.join(directory, CACHE_NAME, key.slice(0, 2), key)
  }

  /**
   * @param {string} directory
   * @returns {string[]} the names of the files in the cache directory's entry directories
   */
  function listCacheFiles (directory) {
    const root = path.join(directory, CACHE_NAME)
    if (!existsSync(root)) return []
    return readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .flatMap(entry => readdirSync(path.join(root, entry.name)))
  }

  /**
   * @param {string} directory
   * @returns {string[]} the request logs in the cache directory, and the files that name the parsers of their
   *   processes
   */
  function listRequestLogs (directory) {
    const root = path.join(directory, CACHE_NAME)
    if (!existsSync(root)) return []
    return readdirSync(root).filter(name => name.startsWith('requests-'))
  }

  /**
   * @param {string} directory
   * @returns {string[]} the files in the cache directory that are not entries
   */
  function listOtherCacheFiles (directory) {
    return listCacheFiles(directory).filter(name => !/^[\da-f]{40}$/.test(name))
  }

  /**
   * @param {ChildRun[]} runs
   * @param {keyof ChildCounts} name
   */
  function sum (runs, name) {
    return runs.reduce((total, { stats }) => total + stats[name], 0)
  }

  it('instruments each module once, for the children that ask for it, as they would instrument it', function () {
    this.timeout(60_000)
    const alone = run(makeDirectory(), 'all')
    const directory = makeDirectory()

    const { runs, isLogKept, served, parentPid } = runParent(directory, 'serve', { children: 3 })

    assert.equal(alone.stats.instrumentedHere, MODULES)
    for (const { outputs, stats } of runs) {
      assert.deepEqual(outputs, alone.outputs)
      assert.equal(stats.instrumentedHere, 0)
      assert.equal(stats.cacheHits, MODULES)
      assert.equal(stats.requestFallbacks, 0)
      assert.equal(stats.requestErrors, 0)
    }
    // One child asks for each module; the others wait for its entry.
    assert.equal(sum(runs, 'requests'), MODULES)
    assert.equal(sum(runs, 'requestHits'), MODULES)
    // The module each child instruments before the others, too.
    assert.equal(served.requests, MODULES + 1)
    assert.equal(served.written, MODULES + 1)
    assert.equal(served.notWritten, 0)
    assert.equal(isLogKept, true)
    assert.equal(listCacheFiles(directory).length, MODULES + 1)
    assert.deepEqual(listOtherCacheFiles(directory), [])
    assert.equal(existsSync(requestLogPath(directory, parentPid)), false)
    assert.deepEqual(listRequestLogs(directory), [])
  })

  it('asks for code it does not write to the cache, which its parent then writes there', function () {
    this.timeout(60_000)
    const alone = run(makeDirectory(), 'all')
    const directory = makeDirectory()

    const { runs: [{ outputs, stats }], served } = runParent(directory, 'serve', { which: 'uncached' })

    assert.deepEqual(outputs, alone.outputs)
    assert.equal(stats.instrumentedHere, 0)
    assert.equal(stats.cacheWrites, 0)
    assert.equal(stats.requests, MODULES)
    assert.equal(stats.requestHits, MODULES)
    assert.equal(served.written, MODULES + 1)
    assert.equal(listCacheFiles(directory).length, MODULES + 1)
    assert.deepEqual(listOtherCacheFiles(directory), [])
  })

  it('reports the parser of its parent once its parent has instrumented code for it', function () {
    this.timeout(60_000)
    const directory = makeDirectory()

    const { runs: [{ stats, parser }], parser: parentParser } = runParent(directory, 'serve')

    assert.equal(stats.instrumentedHere, 0)
    assert.equal(stats.requestHits, MODULES)
    assert.ok(['oxc-binding', 'oxc-parser', 'meriyah'].includes(parentParser), parentParser)
    assert.equal(parser, parentParser)
    assert.deepEqual(listRequestLogs(directory), [])
  })

  it('reports no parser for the code its parent instrumented when its parent names no parser', function () {
    this.timeout(60_000)
    const directory = makeDirectory()

    const { runs: [{ stats, parser }] } = runParent(directory, 'unnamed')

    assert.equal(stats.instrumentedHere, 0)
    assert.equal(stats.requestHits, MODULES)
    assert.equal(parser, 'none')
    assert.deepEqual(listRequestLogs(directory), [])
  })

  it('reports no parser for the code its parent instrumented when its parent names a parser it does not know',
    function () {
      this.timeout(60_000)
      const directory = makeDirectory()

      const { runs: [{ stats, parser }] } = runParent(directory, 'misnamed')

      assert.equal(stats.instrumentedHere, 0)
      assert.equal(stats.requestHits, MODULES)
      assert.equal(parser, 'none')
      assert.deepEqual(listRequestLogs(directory), [])
    })

  it('instruments code it does not write to the cache itself, without a lock, when its parent instruments no code ' +
    'for it', function () {
    this.timeout(60_000)
    const alone = run(makeDirectory(), 'all')
    const directory = makeDirectory()

    const { runs: [{ outputs, stats }] } = runParent(directory, 'not-serving', { which: 'uncached' })

    assert.deepEqual(outputs, alone.outputs)
    assert.equal(stats.instrumentedHere, MODULES)
    assert.equal(stats.requests, 0)
    assert.equal(stats.cacheWaits, 0)
    // Taking a lock makes the directory of its entry.
    assert.equal(existsSync(path.join(directory, CACHE_NAME)), false)
  })

  it('instruments code itself when its parent instruments no code for it', function () {
    this.timeout(60_000)
    const alone = run(makeDirectory(), 'all')
    const directory = makeDirectory()

    const { runs: [{ outputs, stats }], isLogKept, served } = runParent(directory, 'not-serving')

    assert.deepEqual(outputs, alone.outputs)
    assert.equal(stats.requests, 0)
    assert.equal(stats.instrumentedHere, MODULES)
    assert.equal(isLogKept, false)
    assert.equal(served, undefined)
  })

  it('instruments code itself without a cache directory', function () {
    this.timeout(60_000)
    // Without a cache, a process numbers the modules it instruments, the module it instruments first included.
    const { runs: [alone] } = runParent(makeDirectory(), 'not-serving', { which: 'no-cache' })
    const directory = makeDirectory()

    const { runs: [{ outputs, stats }], served } = runParent(directory, 'serve', { which: 'no-cache' })

    assert.equal(alone.stats.instrumentedHere, MODULES)
    assert.deepEqual(outputs, alone.outputs)
    assert.equal(stats.requests, 0)
    assert.equal(stats.instrumentedHere, MODULES)
    assert.equal(served.requests, 0)
  })

  it('instruments code itself when the request log of its parent names another cache salt', function () {
    this.timeout(30_000)
    const alone = run(makeDirectory(), 'all')
    const directory = makeDirectory()
    const log = writeRequestLog(directory, 'another salt')

    const { outputs, stats } = run(directory, 'all')

    assert.deepEqual(outputs, alone.outputs)
    assert.equal(stats.requests, 0)
    assert.equal(stats.instrumentedHere, MODULES)
    assert.equal(readFileSync(log, 'latin1'), 'another salt\n')
  })

  it('instruments code itself once its parent has not written the entry it asked for in 2 seconds', function () {
    this.timeout(30_000)
    const alone = run(makeDirectory(), 'first')
    const directory = makeDirectory()
    const salt = getSalt(directory)
    // Nothing reads the requests in this log.
    const log = writeRequestLog(directory, salt)

    const { outputs, stats, maxWaitMs } = run(directory, 'first')

    assert.deepEqual(outputs, alone.outputs)
    assert.equal(stats.requests, 1)
    assert.equal(stats.requestHits, 0)
    assert.equal(stats.requestFallbacks, 1)
    assert.equal(stats.longWaits, 1)
    assert.equal(stats.instrumentedHere, 1)
    assert.ok(maxWaitMs >= 1900 && maxWaitMs < 4000, `waited ${maxWaitMs} ms`)
    const [key] = listCacheFiles(directory)
    assert.equal(readFileSync(log, 'latin1'), `${salt}\n${key}\n`)
    assert.deepEqual(listOtherCacheFiles(directory), [])
  })

  it('instruments code itself at once when it cannot leave its request beside the entry', function () {
    this.timeout(30_000)
    const alone = run(makeDirectory(), 'all')
    // Keys do not depend on the cache directory.
    const first = makeDirectory()
    run(first, 'first')
    const [key] = listCacheFiles(first)
    const directory = makeDirectory()
    const salt = getSalt(directory)
    const log = writeRequestLog(directory, salt)
    // A directory where the request of the first module would go.
    mkdirSync(path.join(`${entryPath(directory, key)}.request`, 'taken'), { recursive: true })

    const { outputs, stats } = run(directory, 'all')

    assert.deepEqual(outputs, alone.outputs)
    assert.equal(stats.requestErrors, 1)
    assert.equal(stats.requests, 0)
    assert.equal(stats.cacheWaits, 0)
    assert.equal(stats.instrumentedHere, MODULES)
    assert.equal(readFileSync(log, 'latin1'), `${salt}\n`)
    assert.deepEqual(listOtherCacheFiles(directory), [`${key}.request`])
  })

  it('instruments code itself at once when its parent has removed its request log', function () {
    this.timeout(60_000)
    const alone = run(makeDirectory(), 'all')
    const directory = makeDirectory()

    const { runs: [{ outputs, stats }], served } = runParent(directory, 'stop')

    assert.deepEqual(outputs, alone.outputs)
    assert.equal(stats.requestErrors, 1)
    assert.equal(stats.requests, 0)
    assert.equal(stats.cacheWaits, 0)
    assert.equal(stats.instrumentedHere, MODULES)
    assert.equal(served.requests, 1)
    assert.deepEqual(listOtherCacheFiles(directory), [])
    assert.deepEqual(listRequestLogs(directory), [])
  })

  it('removes a request log of an earlier process with its id when no thread instruments code', function () {
    this.timeout(60_000)
    const alone = run(makeDirectory(), 'all')
    const directory = makeDirectory()

    const { runs: [{ outputs, stats }], isLogKept, served } = runParent(directory, 'stale', { threads: 0 })

    assert.deepEqual(outputs, alone.outputs)
    assert.equal(stats.requests, 0)
    assert.equal(stats.instrumentedHere, MODULES)
    assert.equal(isLogKept, false)
    assert.equal(served, undefined)
    assert.deepEqual(listRequestLogs(directory), [])
  })

  it('asks for the next module after its parent could not instrument one', function () {
    this.timeout(60_000)
    const alone = run(makeDirectory(), 'all')
    const directory = makeDirectory()

    const { runs: [{ outputs, stats }], served } = runParent(directory, 'serve', { which: 'invalid' })

    assert.equal(outputs[0], 'export default (')
    assert.deepEqual(outputs.slice(1), alone.outputs)
    assert.equal(stats.requests, MODULES + 1)
    assert.equal(stats.requestHits, MODULES)
    assert.equal(stats.requestFallbacks, 1)
    assert.equal(stats.instrumentedHere, 1)
    assert.equal(stats.failures, 1)
    assert.equal(served.notWritten, 1)
    assert.equal(served.written, MODULES + 1)
    assert.deepEqual(listOtherCacheFiles(directory), [])
  })

  it('writes no entry and releases the lock for a request that does not have its key or cannot be read', () => {
    const script = `
      const fs = require('node:fs')
      const path = require('node:path')
      const { serialize } = require('node:v8')
      const { instrumentRequestedCode, stats } = require(${JSON.stringify(INSTRUMENT_SOURCE)})
      const [cacheDirectory] = process.argv.slice(1)
      const results = [
        serialize({ code: 'exports.a = 1', filename: '/repository/a.js', isModule: false, root: '/repository/' }),
        Buffer.from('not a request'),
      ].map((request, index) => {
        const key = String(index).repeat(40)
        const entry = path.join(cacheDirectory, ${JSON.stringify(CACHE_NAME)}, key.slice(0, 2), key)
        fs.mkdirSync(path.dirname(entry), { recursive: true })
        fs.writeFileSync(entry + '.lock', String(process.pid))
        fs.writeFileSync(entry + '.request', request)
        const written = instrumentRequestedCode(cacheDirectory, key)
        return { written, files: fs.readdirSync(path.dirname(entry)) }
      })
      process.stdout.write(JSON.stringify({ results, failures: stats.failures }))
    `
    const directory = makeDirectory()

    const { results, failures } = JSON.parse(execFileSync(process.execPath, ['-e', script, directory]).toString())

    assert.deepEqual(results, [{ written: false, files: [] }, { written: false, files: [] }])
    // The code that does not have the key is not instrumented.
    assert.equal(failures, 1)
  })
})
