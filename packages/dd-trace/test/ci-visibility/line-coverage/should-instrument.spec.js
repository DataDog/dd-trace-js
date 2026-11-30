'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const path = require('node:path')

const { describe, it } = require('mocha')

const LINE_COVERAGE = path.join(__dirname, '../../../src/ci-visibility/line-coverage')

// Works in a fresh process, so the root other specs set is left alone. Takes steps as JSON, each a root and the
// paths to ask about under it, in order, and prints the paths line coverage instruments at each step.
const SCRIPT = `
  const lineCoverage = require(${JSON.stringify(LINE_COVERAGE)})
  const steps = JSON.parse(process.argv[1])
  process.stdout.write(JSON.stringify(steps.map(({ root, filenames }) => {
    lineCoverage.setRoot(root)
    return filenames.filter(filename => lineCoverage.shouldInstrument(filename))
  })))
`

/**
 * @param {{ root: string, filenames: string[] }[]} steps
 * @returns {string[][]}
 */
function run (steps) {
  return JSON.parse(execFileSync(process.execPath, ['-e', SCRIPT, JSON.stringify(steps)]).toString())
}

describe('line coverage shouldInstrument', () => {
  it('takes files under the root, outside node_modules and outside directories whose name starts with a dot', () => {
    const root = path.resolve('/repository')
    const instrumented = [
      path.join(root, 'index.js'),
      path.join(root, 'src', 'deep', 'module.js'),
      path.join(root, '.eslintrc.js'),
      path.join(root, 'src', '.hidden.js'),
      path.join(root, 'node_modules_old', 'module.js'),
      path.join(root, 'src', 'node_modules.js'),
    ]
    const skipped = [
      path.join(root, 'node_modules', 'package', 'index.js'),
      path.join(root, 'packages', 'a', 'node_modules', 'b', 'index.js'),
      path.join(root, '.storybook', 'main.js'),
      path.join(root, 'src', '.cache', 'module.js'),
      path.join(root, 'src', 'node_modules'),
      `${root}-other${path.sep}module.js`,
      root,
    ]
    const filenames = [...instrumented, ...skipped]

    // The second step asks again, as Jest does for each test file.
    assert.deepEqual(run([{ root, filenames }, { root, filenames }]), [instrumented, instrumented])
  })

  it('answers for the root set last', () => {
    const first = path.resolve('/first')
    const second = path.resolve('/second')
    const filenames = [path.join(first, 'module.js'), path.join(second, 'module.js')]

    assert.deepEqual(run([{ root: first, filenames }, { root: second, filenames }]), [
      [path.join(first, 'module.js')],
      [path.join(second, 'module.js')],
    ])
  })
})
