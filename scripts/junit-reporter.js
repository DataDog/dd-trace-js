'use strict'

const path = require('node:path')
const MochaJUnitReporter = require('mocha-junit-reporter')

const root = path.resolve(__dirname, '..')
const inGitHubActions = process.env.GITHUB_ACTIONS === 'true'

/**
 * Thin wrapper around mocha-junit-reporter that rewrites absolute `file`
 * attributes to paths relative to the repository root.
 */
class JUnitReporter extends MochaJUnitReporter {
  /**
   * @param {import('mocha').Test | import('mocha').Hook} test
   * @param {Error} [error]
   */
  getTestcaseData (test, error) {
    if (inGitHubActions && error && test.file) {
      const file = path.relative(root, test.file).split(path.sep).join('/')
      if (file && file !== '..' && !file.startsWith('../') && !path.isAbsolute(file)) {
        process.stdout.write(`\nFailed test file: ${JSON.stringify(file)}\n`)
      }
    }
    return super.getTestcaseData(test, error)
  }

  getTestsuiteData (suite) {
    const testSuite = super.getTestsuiteData(suite)
    const attrs = testSuite.testsuite[0]._attr
    if (attrs.file) {
      attrs.file = path.relative(root, attrs.file)
    }
    return testSuite
  }
}

module.exports = JUnitReporter
