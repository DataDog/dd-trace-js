'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const path = require('node:path')

const { describe, it } = require('mocha')

const LINE_COVERAGE = path.join(__dirname, '../../../src/ci-visibility/line-coverage')

const CODE = 'function add (a, b) {\n  return a + b\n}\nmodule.exports = { add }\n'

// Instruments CODE in a fresh process, as a Vitest main process does for its workers.
const INSTRUMENT_SCRIPT = `
  const { instrumentSource } = require(${JSON.stringify(LINE_COVERAGE)})
  process.stdout.write(instrumentSource(${JSON.stringify(CODE)}, '/repository/add.js'))
`

// Collects in a fresh process, as a Vitest worker does, runs the instrumented code it reads from stdin,
// then instruments code of its own. Prints which modules that instrument code were loaded at each step.
const RUN_SCRIPT = `
  const { readFileSync } = require('node:fs')
  const path = require('node:path')
  const vm = require('node:vm')
  const lineCoverage = require(${JSON.stringify(LINE_COVERAGE)})
  const files = ['instrument.js', 'original-positions.js', 'source-map.js']
  const loaded = () => files.filter(file => require.cache[path.join(${JSON.stringify(LINE_COVERAGE)}, file)])
  const instrumented = readFileSync(0, 'utf8')
  lineCoverage.enable({ root: '/repository' })
  lineCoverage.installGlobal(globalThis)
  const afterEnable = loaded()
  const isInstrumented = lineCoverage.isInstrumented(instrumented)
  const module = { exports: {} }
  vm.runInThisContext('(function (module) {' + instrumented + '\\n})')(module)
  const sum = module.exports.add(1, 2)
  const afterRun = loaded()
  const own = lineCoverage.instrumentSource('module.exports = 1\\n', '/repository/one.js')
  process.stdout.write(JSON.stringify({
    afterEnable,
    isInstrumented,
    sum,
    afterRun,
    isOwnInstrumented: lineCoverage.isInstrumented(own),
    afterInstrumenting: loaded(),
  }))
`

describe('line coverage module loading', () => {
  it('loads the modules that instrument code only when the process instruments code', () => {
    const instrumented = execFileSync(process.execPath, ['-e', INSTRUMENT_SCRIPT]).toString()
    assert.notEqual(instrumented, CODE)

    const result = JSON.parse(execFileSync(process.execPath, ['-e', RUN_SCRIPT], { input: instrumented }).toString())

    assert.deepEqual(result.afterEnable, [])
    assert.equal(result.isInstrumented, true)
    assert.equal(result.sum, 3)
    assert.deepEqual(result.afterRun, [])
    assert.equal(result.isOwnInstrumented, true)
    // Code without a source map needs no table of original positions.
    assert.deepEqual(result.afterInstrumenting, ['instrument.js', 'source-map.js'])
  })
})
