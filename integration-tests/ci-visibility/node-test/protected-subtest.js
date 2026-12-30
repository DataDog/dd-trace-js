'use strict'

const { test } = require('node:test')

const { preventFailureSuppression } = require('dd-trace/ci/test-annotations')

test('quarantined parent', async (t) => {
  await t.test('must fail', preventFailureSuppression(() => {
    throw new Error('must fail')
  }))
})
