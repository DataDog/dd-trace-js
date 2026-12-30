'use strict'

const { test } = require('node:test')

const { noAutoRetry } = require('dd-trace/ci/test-annotations')

test('same name', () => {
  throw new Error('is not fixed')
})
test('same name', async (t) => {
  await t.test('runs once', noAutoRetry(() => {}))
})
