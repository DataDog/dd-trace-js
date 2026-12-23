'use strict'

const { test } = require('node:test')

const { noAutoRetry } = require('dd-trace/ci/test-annotations')

let runs = 0

test('parent', async (t) => {
  await t.test('runs once', noAutoRetry(() => {
    if (runs++ === 0) throw new Error('only fails once')
  }))
})
