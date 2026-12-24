'use strict'

const { test } = require('node:test')

let attempts = 0

test('parent', { only: true }, async (t) => {
  if (attempts++ === 0) {
    t.runOnly(true)
    throw new Error('flaky')
  }
  await t.test('subtest', () => {
    throw new Error('always fails')
  })
})
