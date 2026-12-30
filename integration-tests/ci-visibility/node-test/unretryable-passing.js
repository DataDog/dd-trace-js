'use strict'

const { test } = require('node:test')

const { noAutoRetry } = require('dd-trace/ci/test-annotations')

test('parent', async (t) => {
  await t.test('runs once', noAutoRetry(() => {}))
})
