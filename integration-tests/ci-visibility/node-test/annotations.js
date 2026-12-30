'use strict'

const { test } = require('node:test')

const { noAutoRetry, preventFailureSuppression } = require('dd-trace/ci/test-annotations')

test('must fail', preventFailureSuppression(() => {
  throw new Error('must fail')
}))
test('no auto retry', noAutoRetry(() => {
  throw new Error('no auto retry')
}))
