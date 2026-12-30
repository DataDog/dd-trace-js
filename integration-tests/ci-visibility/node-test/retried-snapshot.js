'use strict'

const { test } = require('node:test')

let runs = 0

test('parent', async (t) => {
  t.assert.snapshot('parent')
  await t.test('subtest', (t) => {
    t.assert.snapshot('subtest')
  })
  if (runs++ < 2 && process.env.IS_FLAKY) throw new Error('flaky')
})
