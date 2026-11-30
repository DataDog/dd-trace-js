'use strict'

const assert = require('node:assert/strict')
const vm = require('node:vm')

const { describe, it } = require('mocha')

const { instrumentSource } = require('../../../src/ci-visibility/line-coverage')
const { encodeTable, LineCoverageCollector, LineSet } = require('../../../src/ci-visibility/line-coverage/collector')

const FILENAME = '/repository/branches.js'

// Its initialiser takes the branch that the global `branch` selects: lines 4 and 5, or 4, 6 and 7.
const SOURCE = `'use strict'

let branch
if (globalThis.branch === 'first') {
  branch = 'first'
} else {
  branch = 'second'
}

module.exports = function getBranch () {
  return branch
}
`

/**
 * @param {LineSet} lineSet
 * @param {LineCoverageCollector} collector
 * @returns {Record<string, number[]>}
 */
function toLines (lineSet, collector) {
  const lines = {}
  for (const [file, bitmap] of lineSet.bitmaps) {
    const fileLines = []
    for (let line = 0; line < bitmap.length * 8; line++) {
      if (bitmap[line >> 3] & (1 << (line & 7))) fileLines.push(line)
    }
    lines[collector.filename(file)] = fileLines
  }
  return lines
}

describe('line coverage of initialiser lines', () => {
  // A framework can run a module more than once, as Jest does once per test file, each copy with its own
  // globals. A file's initialiser lines are what it ran anywhere in the process, in any copy.
  it('credits a test with the initialiser lines its file ran in every module copy so far', () => {
    const instrumented = instrumentSource(SOURCE, FILENAME, {})
    const collector = new LineCoverageCollector()
    let owner = collector.unowned
    collector.resolveOwner = () => owner

    const loadCopy = branch => {
      const context = vm.createContext({ branch })
      collector.install(vm.runInContext('this', context))
      const module = { exports: {} }
      const evaluate = vm.runInContext(`(function (exports, require, module) {${instrumented}\n})`, context)
      evaluate(module.exports, require, module)
      collector.boundary()
      return module.exports
    }
    const runTest = getBranch => {
      const test = collector.createOwner()
      owner = test
      collector.boundary()
      getBranch()
      collector.boundary()
      owner = collector.unowned
      test.open = false
      const lines = new LineSet()
      collector.takeLines(test, lines)
      return toLines(lines, collector)
    }

    const first = loadCopy('first')
    const beforeSecondCopy = runTest(first)
    const second = loadCopy('second')
    const ofSecondCopy = runTest(second)
    const afterSecondCopy = runTest(first)

    assert.deepStrictEqual(beforeSecondCopy, { [FILENAME]: [1, 3, 4, 5, 10, 11] })
    assert.deepStrictEqual(ofSecondCopy, { [FILENAME]: [1, 3, 4, 5, 6, 7, 10, 11] })
    assert.deepStrictEqual(afterSecondCopy, { [FILENAME]: [1, 3, 4, 5, 6, 7, 10, 11] })
    assert.deepStrictEqual(toLines(collector.sharedInit, collector), { [FILENAME]: [1, 3, 4, 5, 6, 7, 10] })
  })
})

describe('line coverage of a large module', () => {
  it('records the lines of a module whose slots take more than a hundred words', () => {
    // Function `i` starts on line 13 * i + 11, after ten empty lines, so a change of line between slots
    // can take more than one digit of the slot table.
    const functionCount = 1200
    const gap = '\n'.repeat(10)
    let source = ''
    for (let i = 0; i < functionCount; i++) source += `${gap}function f${i} (x) {\n  return x + ${i}\n}\n`
    source += `module.exports = [${Array.from({ length: functionCount }, (_, i) => `f${i}`).join(', ')}]\n`
    const instrumented = instrumentSource(source, FILENAME, {})
    const collector = new LineCoverageCollector()
    let owner = collector.unowned
    collector.resolveOwner = () => owner
    const context = vm.createContext({})
    collector.install(vm.runInContext('this', context))
    const module = { exports: {} }
    const evaluate = vm.runInContext(`(function (exports, require, module) {${instrumented}\n})`, context)
    evaluate(module.exports, require, module)
    collector.boundary()

    const runTest = called => {
      const test = collector.createOwner()
      owner = test
      collector.boundary()
      for (const i of called) module.exports[i](1)
      collector.boundary()
      owner = collector.unowned
      test.open = false
      const lines = new LineSet()
      collector.takeLines(test, lines)
      return toLines(lines, collector)
    }
    // The file's initialiser lines, its declarations and its export, and the body of each function called.
    const linesOf = called => {
      const lines = [13 * functionCount + 1]
      for (let i = 0; i < functionCount; i++) lines.push(13 * i + 11)
      for (const i of called) lines.push(13 * i + 12)
      return { [FILENAME]: lines.sort((a, b) => a - b) }
    }

    assert.deepStrictEqual(runTest([0, 1, 599, 1170, 1199]), linesOf([0, 1, 599, 1170, 1199]))
    assert.deepStrictEqual(runTest([2, 1180]), linesOf([2, 1180]))
  })
})

describe('line coverage of a module whose slots stand for several files', () => {
  it('takes the same bitmaps as adding each line, when the file changes between slots', () => {
    const filenames = ['/repository/a.js', '/repository/b.js']
    // The first two slots are initialiser lines. The lines of b.js start past a new bitmap's first 32 bytes and
    // later need a larger one.
    const slots = [
      { source: 0, line: 1, init: true },
      { source: 1, line: 2, init: true },
      { source: 0, line: 5 },
      { source: 0, line: 9 },
      { source: 1, line: 300 },
      { source: 0, line: 12 },
      { source: 1, line: 301 },
      { source: 1, line: 700 },
      { source: 0, line: 3 },
    ]
    const { lines, sourceOfSlot } = encodeTable(slots)
    const collector = new LineCoverageCollector()
    const id = collector.define('several-files', filenames, lines, sourceOfSlot)
    let owner = collector.unowned
    collector.resolveOwner = () => owner

    // Stands for the module's instrumented code: it reports its word, then clears it.
    const words = new Int32Array(1)
    let readGeneration = 0
    const reader = (scratch, generation) => {
      if (generation === readGeneration) return 0
      readGeneration = generation
      scratch[0] = id
      scratch[1] = words[0]
      words[0] = 0
      return 2
    }
    const run = slotIndexes => {
      collector.touch(id, reader)
      for (const slot of slotIndexes) words[0] |= 1 << slot
      collector.boundary()
    }

    run([0, 1])
    const test = collector.createOwner()
    owner = test
    collector.boundary()
    run([2, 3, 4, 5, 6, 7, 8])
    owner = collector.unowned
    test.open = false

    const [a, b] = filenames.map(filename => collector.fileIndex(filename))
    const taken = new LineSet()
    taken.add(a, 40)
    collector.takeLines(test, taken)

    const expected = new LineSet()
    expected.add(a, 40)
    for (const slot of [2, 3, 4, 5, 6, 7, 8]) expected.add(slots[slot].source === 0 ? a : b, slots[slot].line)
    for (const file of [a, b]) expected.addBitmap(file, collector.init.bitmaps.get(file))

    assert.deepStrictEqual(taken.bitmaps, expected.bitmaps)
    assert.deepStrictEqual(toLines(taken, collector), {
      [filenames[0]]: [1, 3, 5, 9, 12, 40],
      [filenames[1]]: [2, 300, 301, 700],
    })
  })
})
