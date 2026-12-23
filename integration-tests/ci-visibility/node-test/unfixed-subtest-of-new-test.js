'use strict'

const { test } = require('node:test')

for (const failingAttempt of [1, 2]) {
  let attempts = 0
  test(`fails in attempt ${failingAttempt}`, async (t) => {
    attempts++
    await t.test('subtest', () => {
      if (attempts === failingAttempt) throw new Error('is not fixed')
    })
  })
}
