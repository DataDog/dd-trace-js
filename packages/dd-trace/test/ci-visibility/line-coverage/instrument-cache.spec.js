'use strict'

const assert = require('node:assert/strict')
const { execFileSync, spawn, spawnSync } = require('node:child_process')
const { once } = require('node:events')
const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')

const { afterEach, beforeEach, describe, it } = require('mocha')

const LINE_COVERAGE = path.join(__dirname, '../../../src/ci-visibility/line-coverage')
const INSTRUMENT_SOURCE = path.join(LINE_COVERAGE, 'instrument-source.js')
const FIXTURES = path.join(__dirname, 'fixtures')

// Instruments compiler fixture modules in a fresh process, with the cache directory it is given: `all` of them or the
// `first`. With `read-only`, it writes nothing to the cache. With `gated`, it first instruments a module of its own,
// so that the parser is loaded, then prints `ready` and waits for a byte on its standard input. Prints the
// instrumented code of each module, and the cache counts of the modules it was asked for.
const SCRIPT = `
  const path = require('node:path')
  const { instrumentSource, setRoot, stats } = require(${JSON.stringify(INSTRUMENT_SOURCE)})
  const [cacheDirectory, which, write, gate] = process.argv.slice(1)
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
  setRoot('/repository')
  const instrument = ({ code, filename, map }) =>
    instrumentSource(code, filename, { sourceMap: map, cacheDirectory, writeCache: write !== 'read-only' })
  const counts = () => ({ files: stats.files, cacheHits: stats.cacheHits, cacheWrites: stats.cacheWrites,
    cacheWaits: stats.cacheWaits, cacheWaitMs: Number(stats.cacheWaitNs) / 1e6 })
  if (gate === 'gated') {
    instrumentSource('exports.ready = true', '/repository/ready.js', { cacheDirectory, writeCache: false })
    process.stdout.write('ready\\n')
    for (;;) {
      try {
        require('node:fs').readSync(0, Buffer.alloc(1))
        break
      } catch (error) {
        if (error.code !== 'EAGAIN') throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1)
      }
    }
  }
  const before = counts()
  const outputs = which === 'all' ? modules.map(instrument) : [instrument(modules[0])]
  const after = counts()
  for (const name of Object.keys(after)) after[name] -= before[name]
  process.stdout.write(JSON.stringify({ outputs, stats: after }) + '\\n')
`

const MODULES = 19

describe('line coverage cache of instrumented code', () => {
  /** @type {string[]} */
  let directories

  beforeEach(() => {
    directories = []
  })

  afterEach(() => {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true })
  })

  function makeDirectory () {
    const directory = mkdtempSync(path.join(tmpdir(), 'dd-line-coverage-cache-'))
    directories.push(directory)
    return directory
  }

  /**
   * @typedef {{ files: number, cacheHits: number, cacheWrites: number, cacheWaits: number, cacheWaitMs: number }}
   *   CacheCounts
   * @typedef {{ outputs: string[], stats: CacheCounts }} RunResult
   */

  /**
   * @param {string} output
   * @returns {RunResult}
   */
  function parseRun (output) {
    return JSON.parse(output.trim().split('\n').pop())
  }

  /**
   * @param {string} directory
   * @param {'all' | 'first'} which
   * @param {'write' | 'read-only'} [write]
   * @returns {RunResult}
   */
  function run (directory, which, write = 'write') {
    return parseRun(execFileSync(process.execPath, ['-e', SCRIPT, directory, which, write], { encoding: 'utf8' }))
  }

  /**
   * Starts a process that instruments once `start` is called.
   *
   * @param {string} directory
   * @param {'all' | 'first'} which
   * @returns {{ ready: Promise<void>, start: () => void, result: Promise<RunResult> }}
   */
  function runGated (directory, which) {
    const child = spawn(process.execPath, ['-e', SCRIPT, directory, which, 'write', 'gated'], {
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    child.stdout.setEncoding('utf8')
    let output = ''
    let onReady
    const ready = new Promise(resolve => { onReady = resolve })
    child.stdout.on('data', chunk => {
      output += chunk
      if (output.startsWith('ready\n')) onReady()
    })
    const result = once(child, 'close').then(([exitCode]) => {
      assert.equal(exitCode, 0)
      return parseRun(output)
    })
    return { ready, start: () => child.stdin.end('1'), result }
  }

  /**
   * @param {string} directory
   * @param {string} key
   */
  function entryPath (directory, key) {
    return path.join(directory, 'dd-trace-line-coverage', key.slice(0, 2), key)
  }

  /**
   * @param {string} directory
   * @returns {string[]} the names of the files in the cache directory's entry directories
   */
  function listCacheFiles (directory) {
    const root = path.join(directory, 'dd-trace-line-coverage')
    if (!existsSync(root)) return []
    return readdirSync(root).flatMap(name => readdirSync(path.join(root, name)))
  }

  /**
   * The key, cache entry and instrumented code of the first module, from a process with a cache of its own.
   * Keys do not depend on the cache directory.
   */
  function cacheFirstModule () {
    const directory = makeDirectory()
    const { outputs } = run(directory, 'first')
    const [key] = listCacheFiles(directory)
    return { key, entry: readFileSync(entryPath(directory, key), 'utf8'), output: outputs[0] }
  }

  it('instruments each module once among processes that instrument the same modules at once', async function () {
    this.timeout(60_000)
    const directory = makeDirectory()

    const processes = Array.from({ length: 4 }, () => runGated(directory, 'all'))
    await Promise.all(processes.map(({ ready }) => ready))
    for (const { start } of processes) start()
    const runs = await Promise.all(processes.map(({ result }) => result))

    const alone = run(makeDirectory(), 'all')
    assert.equal(alone.outputs.length, MODULES)
    assert.equal(alone.stats.files, MODULES)
    for (const { outputs, stats } of runs) {
      assert.deepEqual(outputs, alone.outputs)
      assert.equal(stats.files + stats.cacheHits, MODULES)
    }
    assert.equal(runs.reduce((sum, { stats }) => sum + stats.files, 0), MODULES)
    assert.equal(runs.reduce((sum, { stats }) => sum + stats.cacheWrites, 0), MODULES)
    assert.equal(listCacheFiles(directory).length, MODULES)
  })

  it('returns the code that the process holding the lock caches while it waits', async function () {
    this.timeout(30_000)
    const { key } = cacheFirstModule()
    const directory = makeDirectory()
    const entry = entryPath(directory, key)
    mkdirSync(path.dirname(entry), { recursive: true })
    // This process holds the lock, and caches code that only a read of the cache can return.
    writeFileSync(`${entry}.lock`, String(process.pid))
    const code = '/* instrumented by another process */'
    writeFileSync(`${entry}.next`, `${key}:${code.length}\n${code}`)

    const waiting = runGated(directory, 'first')
    await waiting.ready
    waiting.start()
    // After the process has found the entry locked. It returns the entry however late it comes.
    await new Promise(resolve => setTimeout(resolve, 100))
    renameSync(`${entry}.next`, entry)
    rmSync(`${entry}.lock`)
    const { outputs, stats } = await waiting.result

    assert.deepEqual(outputs, [code])
    assert.equal(stats.files, 0)
    assert.equal(stats.cacheHits, 1)
    assert.equal(stats.cacheWrites, 0)
  })

  it('instruments the code at once when the process that locked its entry has exited', function () {
    this.timeout(30_000)
    const { key, entry: cached, output } = cacheFirstModule()
    const directory = makeDirectory()
    const entry = entryPath(directory, key)
    mkdirSync(path.dirname(entry), { recursive: true })
    const { pid } = spawnSync(process.execPath, ['-e', ''])
    writeFileSync(`${entry}.lock`, String(pid))

    const { outputs, stats } = run(directory, 'first')

    assert.deepEqual(outputs, [output])
    assert.equal(stats.files, 1)
    assert.equal(stats.cacheWaits, 1)
    // Well under the 2 seconds that a live holder is waited for.
    assert.ok(stats.cacheWaitMs < 1000, `waited ${stats.cacheWaitMs} ms`)
    assert.equal(readFileSync(entry, 'utf8'), cached)
  })

  it('instruments the code at once when its entry was locked long ago, whoever holds the lock', function () {
    this.timeout(30_000)
    const { key, output } = cacheFirstModule()
    const directory = makeDirectory()
    const entry = entryPath(directory, key)
    mkdirSync(path.dirname(entry), { recursive: true })
    writeFileSync(`${entry}.lock`, String(process.pid))
    const anHourAgo = new Date(Date.now() - 3_600_000)
    utimesSync(`${entry}.lock`, anHourAgo, anHourAgo)

    const { outputs, stats } = run(directory, 'first')

    assert.deepEqual(outputs, [output])
    assert.equal(stats.files, 1)
    assert.equal(stats.cacheWaits, 1)
    assert.ok(stats.cacheWaitMs < 1000, `waited ${stats.cacheWaitMs} ms`)
  })

  it('instruments the code when its entry is cut short, and caches it whole', function () {
    this.timeout(30_000)
    const { key, entry: cached, output } = cacheFirstModule()
    const directory = makeDirectory()
    const entry = entryPath(directory, key)
    mkdirSync(path.dirname(entry), { recursive: true })
    writeFileSync(entry, cached.slice(0, Math.floor(cached.length / 2)))

    const { outputs, stats } = run(directory, 'first')

    assert.deepEqual(outputs, [output])
    assert.equal(stats.files, 1)
    assert.equal(stats.cacheWrites, 1)
    assert.equal(readFileSync(entry, 'utf8'), cached)
    assert.equal(run(directory, 'first').stats.cacheHits, 1)
  })

  it('instruments every module when the cache directory cannot be written', function () {
    this.timeout(30_000)
    const directory = makeDirectory()
    // A file where the directory of cached code would go.
    writeFileSync(path.join(directory, 'dd-trace-line-coverage'), '')

    const { outputs, stats } = run(directory, 'all')

    assert.deepEqual(outputs, run(makeDirectory(), 'all').outputs)
    assert.equal(stats.files, MODULES)
    assert.equal(stats.cacheWrites, 0)
    assert.equal(stats.cacheWaits, 0)
  })

  it('reads cached code but writes none when asked not to write it', function () {
    this.timeout(30_000)
    const { hasCachedCode } = require(INSTRUMENT_SOURCE)
    const directory = makeDirectory()

    const readOnly = run(directory, 'all', 'read-only')

    assert.deepEqual(readOnly.outputs, run(makeDirectory(), 'all').outputs)
    assert.equal(readOnly.stats.files, MODULES)
    assert.equal(readOnly.stats.cacheWrites, 0)
    assert.equal(hasCachedCode(directory), false)

    run(directory, 'all')
    assert.equal(hasCachedCode(directory), true)
    const { outputs, stats } = run(directory, 'all', 'read-only')
    assert.deepEqual(outputs, readOnly.outputs)
    assert.equal(stats.cacheHits, MODULES)
    assert.equal(stats.files, 0)
  })
})
