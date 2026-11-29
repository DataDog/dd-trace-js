'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')

const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')

const LINE_COVERAGE = path.join(__dirname, '../../../src/ci-visibility/line-coverage')
const FIXTURES = path.join(__dirname, 'fixtures')

// Instruments the output of every compiler fixture through the pool in a fresh process, the pool's size set by
// _DD_LINE_COVERAGE_INSTRUMENT_THREADS. Prints a hash of each module's instrumented code, how many modules came
// back instrumented, and how many the process's own thread instrumented.
const SCRIPT = `
  const { createHash } = require('node:crypto')
  const path = require('node:path')
  const { setRoot } = require(${JSON.stringify(path.join(LINE_COVERAGE, 'index.js'))})
  const { stats } = require(${JSON.stringify(path.join(LINE_COVERAGE, 'instrument-source.js'))})
  const { instrumentSourceInThreads } = require(${JSON.stringify(path.join(LINE_COVERAGE, 'instrument-pool.js'))})
  const [cacheDirectory, mode] = process.argv.slice(1)
  const modules = []
  for (const fixture of ['compiled-exports.json', 'compiled-initialisers.json']) {
    const { compilers } = require(path.join(${JSON.stringify(FIXTURES)}, fixture))
    for (const [compiler, { modules: compiled }] of Object.entries(compilers)) {
      for (const [name, { code, map }] of Object.entries(compiled)) {
        modules.push({ name: fixture + ' ' + compiler + ' ' + name, code: code.join('\\n'), map })
      }
    }
  }
  setRoot('/repository')
  Promise.all(modules.map(({ name, code, map }, index) => {
    // A function is not copied to another thread, and JSON leaves it out of the module's key.
    const sourceMap = mode === 'uncloneable' && index === 0 ? { ...map, toString () {} } : map
    const filename = '/repository/dist/' + name.split(' ').pop().replace(/\\.ts$/, '.js')
    return instrumentSourceInThreads(code, filename, {
      sourceMap,
      cacheDirectory: mode === 'no-cache' ? undefined : cacheDirectory,
    })
  })).then(outputs => {
    const hashes = {}
    let instrumented = 0
    outputs.forEach((output, index) => {
      hashes[modules[index].name] = createHash('sha256').update(output).digest('hex')
      if (output !== modules[index].code) instrumented++
    })
    process.stdout.write(JSON.stringify({ hashes, instrumented, instrumentedHere: stats.files }))
  })
`

describe('line coverage instrument pool', () => {
  /** @type {string[]} */
  let cacheDirectories

  beforeEach(() => {
    cacheDirectories = []
  })

  afterEach(() => {
    for (const directory of cacheDirectories) rmSync(directory, { recursive: true, force: true })
  })

  /**
   * @param {number} threads
   * @param {'all' | 'uncloneable' | 'no-cache'} [mode]
   * @returns {{ hashes: Record<string, string>, instrumented: number, instrumentedHere: number }}
   */
  function instrumentInChild (threads, mode = 'all') {
    // A cache of its own, so each process instruments every module rather than reading another's.
    const cacheDirectory = mkdtempSync(path.join(tmpdir(), 'dd-line-coverage-pool-'))
    cacheDirectories.push(cacheDirectory)
    const output = execFileSync(process.execPath, ['-e', SCRIPT, cacheDirectory, mode], {
      env: { ...process.env, _DD_LINE_COVERAGE_INSTRUMENT_THREADS: String(threads) },
    })
    return JSON.parse(output.toString())
  }

  it('instruments every module the same whatever the number of threads', function () {
    this.timeout(60_000)

    const inProcess = instrumentInChild(0)
    const oneThread = instrumentInChild(1)
    const twoThreads = instrumentInChild(2)

    const modules = Object.keys(inProcess.hashes).length
    assert.equal(modules, 19)
    assert.equal(inProcess.instrumented, modules)
    assert.equal(inProcess.instrumentedHere, modules)
    assert.deepEqual(oneThread.hashes, inProcess.hashes)
    assert.equal(oneThread.instrumentedHere, 0)
    assert.deepEqual(twoThreads.hashes, inProcess.hashes)
    assert.equal(twoThreads.instrumentedHere, 0)
  })

  it('instruments code in its own thread when the code cannot be sent to another', function () {
    this.timeout(60_000)

    const inProcess = instrumentInChild(0)
    const withThreads = instrumentInChild(2, 'uncloneable')

    assert.deepEqual(withThreads.hashes, inProcess.hashes)
    assert.equal(withThreads.instrumentedHere, 1)
  })

  it('instruments code in its own thread without a cache directory, where keys are counted per thread', function () {
    this.timeout(60_000)

    const withoutCache = instrumentInChild(2, 'no-cache')

    assert.equal(withoutCache.instrumented, 19)
    assert.equal(withoutCache.instrumentedHere, 19)
  })

  describe('number of threads', () => {
    /**
     * Starts the pool where the CPU affinity allows `cores` and the files that describe cgroups read as `files`, and
     * counts the threads it starts.
     *
     * @param {number} cores
     * @param {Record<string, string>} files
     */
    function startThreads (cores, files) {
      let threads = 0
      class Worker {
        constructor () {
          threads++
        }

        on () {}
        once () {}
        unref () {}
      }
      const { startInstrumentThreads } = proxyquire(path.join(LINE_COVERAGE, 'instrument-pool.js'), {
        'node:fs': {
          readFileSync (file) {
            if (Object.hasOwn(files, file)) return files[file]
            throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' })
          },
        },
        'node:worker_threads': { Worker },
        '../../profiling/libuv-size': { availableParallelism: () => cores },
        './instrument-source': {
          getInstrumentedCodeKey: () => 'key',
          getRootPrefix: () => '/repository/',
          instrumentSource: code => code,
        },
      })
      startInstrumentThreads('/repository/node_modules/.cache')
      return threads
    }

    beforeEach(function () {
      if (process.platform !== 'linux') this.skip()
    })

    it('leaves a core to the process\'s own thread, up to two threads', () => {
      const unlimited = { '/proc/self/cgroup': '0::/ci\n', '/sys/fs/cgroup/ci/cpu.max': 'max 100000\n' }

      assert.equal(startThreads(16, unlimited), 2)
      assert.equal(startThreads(3, unlimited), 2)
      assert.equal(startThreads(2, unlimited), 1)
      assert.equal(startThreads(1, unlimited), 0)
    })

    it('counts no more cores than the quota of its cgroup v2 or of a cgroup above it allows', () => {
      assert.equal(startThreads(16, {
        '/proc/self/cgroup': '0::/ci/job\n',
        '/sys/fs/cgroup/ci/job/cpu.max': 'max 100000\n',
        '/sys/fs/cgroup/ci/cpu.max': '200000 100000\n',
      }), 1)
      // In a container, its own cgroup can be at the mount point.
      assert.equal(startThreads(16, {
        '/proc/self/cgroup': '0::/docker/1f2e\n',
        '/sys/fs/cgroup/cpu.max': '250000 100000\n',
      }), 1)
    })

    it('counts no more cores than a cgroup v1 CFS quota allows', () => {
      const files = {
        '/proc/self/cgroup': '12:memory:/job\n4:cpu,cpuacct:/job\n',
        '/sys/fs/cgroup/cpu/job/cpu.cfs_quota_us': '200000\n',
        '/sys/fs/cgroup/cpu/job/cpu.cfs_period_us': '100000\n',
      }
      assert.equal(startThreads(16, files), 1)

      files['/sys/fs/cgroup/cpu/job/cpu.cfs_quota_us'] = '-1\n'
      assert.equal(startThreads(16, files), 2)
    })
  })
})
