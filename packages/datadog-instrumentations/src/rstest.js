'use strict'

const { addHook } = require('./helpers/instrument')
const { instrumentGenerateCoverage, instrumentRunTests } = require('./rstest-main')

const RSTEST_SUPPORTED_VERSIONS = ['>=0.12.0']

const hooks = [
  addHook({
    name: '@rstest/core',
    versions: RSTEST_SUPPORTED_VERSIONS,
    filePattern: 'dist/runTests*',
  }, instrumentRunTests),
  addHook({
    name: '@rstest/core',
    versions: RSTEST_SUPPORTED_VERSIONS,
    filePattern: 'dist/generate*',
  }, instrumentGenerateCoverage),
]

module.exports = hooks
