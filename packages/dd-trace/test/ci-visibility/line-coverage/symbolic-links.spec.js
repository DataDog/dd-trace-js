'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { after, before, describe, it } = require('mocha')

const LINE_COVERAGE = path.join(__dirname, '../../../src/ci-visibility/line-coverage')
const COLLECTOR = path.join(LINE_COVERAGE, 'collector')

const CODE = 'function add (a, b) {\n  return a + b\n}\nadd(1, 2)\n'

// Works in a fresh process, so the root other specs set is left alone. Takes a root and modules, each the name of
// its compiled file and of the source its source map names, runs each module in the window of a test of its own,
// and prints the files each test got lines of.
const SCRIPT = `
  const vm = require('node:vm')
  const lineCoverage = require(${JSON.stringify(LINE_COVERAGE)})
  const { LineCoverageCollector, LineSet } = require(${JSON.stringify(COLLECTOR)})
  const { root, code, modules } = JSON.parse(process.argv[1])
  lineCoverage.setRoot(root)
  process.stdout.write(JSON.stringify(modules.map(({ filename, source }) => {
    const sourceMap = {
      version: 3, sources: [source], sourcesContent: [code], names: [], mappings: 'AAAA;AACA;AACA;AACA',
    }
    const instrumented = lineCoverage.instrumentSource(code, filename, { sourceMap })
    const collector = new LineCoverageCollector()
    const context = vm.createContext({})
    collector.install(vm.runInContext('this', context))
    const owner = collector.createOwner()
    collector.resolveOwner = () => owner
    collector.boundary()
    vm.runInContext('(function () {' + instrumented + '\\n})', context)()
    collector.boundary()
    const lineSet = new LineSet()
    collector.takeLines(owner, lineSet)
    return [...lineSet.bitmaps.keys()].map(file => collector.filename(file))
  })))
`

/**
 * @param {string} root
 * @param {string[]} sources the source each module's source map names
 * @returns {string[][]} the files each module's test got lines of
 */
function run (root, sources) {
  const modules = sources.map((source, index) => ({ filename: path.join(root, 'dist', `${index}.js`), source }))
  const input = JSON.stringify({ root, code: CODE, modules })
  return JSON.parse(execFileSync(process.execPath, ['-e', SCRIPT, input]).toString())
}

describe('line coverage of sources reached through symbolic links', () => {
  const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir'
  let directory
  let root
  let outside

  before(() => {
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'line-coverage-links-')))
    root = path.join(directory, 'repository')
    outside = path.join(directory, 'outside')
    fs.mkdirSync(path.join(root, 'src'), { recursive: true })
    fs.mkdirSync(outside)
    for (const name of ['add.ts', 'plain.ts', 'sub.ts']) fs.writeFileSync(path.join(root, 'src', name), CODE)
    fs.writeFileSync(path.join(outside, 'outside.ts'), CODE)
    fs.symlinkSync(path.join(root, 'src'), path.join(root, 'linked'), directoryLinkType)
    fs.symlinkSync(outside, path.join(root, 'out'), directoryLinkType)
  })

  after(() => {
    fs.rmSync(directory, { recursive: true, force: true })
  })

  it('gives the lines of a source in a linked directory to the file the link leads to', () => {
    // Two sources in the same linked directory, after a source in a directory that is not a link.
    const lines = run(root, [
      path.join(root, 'src', 'plain.ts'),
      path.join(root, 'linked', 'add.ts'),
      path.join(root, 'linked', 'sub.ts'),
    ])

    assert.deepStrictEqual(lines, [
      [path.join(root, 'src', 'plain.ts')],
      [path.join(root, 'src', 'add.ts')],
      [path.join(root, 'src', 'sub.ts')],
    ])
  })

  it('gives the lines of a source that is a link to the file the link leads to', function () {
    if (process.platform === 'win32') this.skip()

    fs.symlinkSync(path.join(root, 'src', 'add.ts'), path.join(root, 'src', 'alias.ts'))
    try {
      const lines = run(root, [path.join(root, 'src', 'alias.ts'), path.join(root, 'linked', 'alias.ts')])

      assert.deepStrictEqual(lines, [[path.join(root, 'src', 'add.ts')], [path.join(root, 'src', 'add.ts')]])
    } finally {
      fs.rmSync(path.join(root, 'src', 'alias.ts'))
    }
  })

  it('gives no lines of a source whose link leads out of the root', () => {
    const lines = run(root, [path.join(root, 'out', 'outside.ts')])

    assert.deepStrictEqual(lines, [[]])
  })

  it('gives the lines of a source that is not on disk to its path', () => {
    const lines = run(root, [path.join(root, 'src', 'missing.ts'), path.join(root, 'nowhere', 'missing.ts')])

    assert.deepStrictEqual(lines, [[path.join(root, 'src', 'missing.ts')], [path.join(root, 'nowhere', 'missing.ts')]])
  })
})
