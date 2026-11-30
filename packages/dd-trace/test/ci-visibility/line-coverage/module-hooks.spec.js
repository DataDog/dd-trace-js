'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')

const { describe, it, before, after } = require('mocha')

const LINE_COVERAGE = path.join(__dirname, '../../../src/ci-visibility/line-coverage')

const FILES = {
  'first.mjs': "export function run () {\n  return 'first'\n}\n",
  'second.mjs': "export function run () {\n  return 'second'\n}\n",
  'helper.cjs': "module.exports = 'helper'\n",
}

// Collects in a fresh process, then imports first.mjs and second.mjs through Node's loader and runs them.
// Prints which repo files ran instrumented up to each import. Scenarios: "now" registers the module hooks
// when collecting starts; "deferred" registers them between the two imports; "commonjs" defers them, then
// requires helper.cjs through Node's loader before the imports.
const SCRIPT = `
  const path = require('node:path')
  const { pathToFileURL } = require('node:url')
  const lineCoverage = require(${JSON.stringify(LINE_COVERAGE)})
  const [root, scenario] = process.argv.slice(1)
  async function covered (name) {
    const { run } = await import(pathToFileURL(path.join(root, name)).href)
    run()
    const files = lineCoverage.takeShared().flatMap(part => part.files.map(file => file.filename))
    return [...new Set(files)].sort()
  }
  async function main () {
    lineCoverage.enable({ root, deferModuleHooks: scenario !== 'now' })
    lineCoverage.installGlobal(globalThis)
    if (scenario === 'commonjs') require(path.join(root, 'helper.cjs'))
    const first = await covered('first.mjs')
    if (scenario === 'deferred') lineCoverage.instrumentModulesOnLoad()
    const second = await covered('second.mjs')
    return { first, second }
  }
  main().then(result => process.stdout.write(JSON.stringify(result)))
`

/**
 * Whether line coverage can register module hooks on this Node.js version.
 */
function canUseModuleHooks () {
  // eslint-disable-next-line n/no-unsupported-features/node-builtins
  if (typeof Module.registerHooks !== 'function') return false
  try {
    return require('import-in-the-middle/supports-sync-hooks.mjs').supportsSyncHooks()
  } catch {
    return false
  }
}

describe('line coverage module hooks', () => {
  let root

  before(function () {
    if (!canUseModuleHooks()) this.skip()
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dd-line-coverage-hooks-')))
    for (const [name, code] of Object.entries(FILES)) fs.writeFileSync(path.join(root, name), code)
  })

  after(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true })
  })

  /**
   * @param {'now' | 'deferred' | 'commonjs'} scenario
   * @returns {{ first: string[], second: string[] }}
   */
  function run (scenario) {
    return JSON.parse(execFileSync(process.execPath, ['-e', SCRIPT, root, scenario]).toString())
  }

  it('instruments ECMAScript modules that Node.js loads once collecting starts', () => {
    assert.deepEqual(run('now'), { first: ['first.mjs'], second: ['second.mjs'] })
  })

  it('leaves ECMAScript modules as they are until deferred module hooks are registered', () => {
    assert.deepEqual(run('deferred'), { first: [], second: ['second.mjs'] })
  })

  it('registers deferred module hooks once Node.js compiles a CommonJS module under the root', () => {
    assert.deepEqual(run('commonjs'), { first: ['first.mjs', 'helper.cjs'], second: ['second.mjs'] })
  })
})
