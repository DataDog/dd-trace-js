'use strict'

const NodeEnvironment =
  require('jest-environment-node').TestEnvironment ||
  require('jest-environment-node')

// Clears `test.fn` early on every Jest version, as jestjs/jest#17012 does.
class ReleaseTestFunctionsEnvironment extends NodeEnvironment {
  handleTestEvent (event) {
    if (event.name !== 'run_describe_finish') return
    // Jest 24 and 25 keep tests apart from nested describe blocks.
    for (const child of [...event.describeBlock.children, ...(event.describeBlock.tests || [])]) {
      child.fn = undefined
    }
  }
}

module.exports = ReleaseTestFunctionsEnvironment
