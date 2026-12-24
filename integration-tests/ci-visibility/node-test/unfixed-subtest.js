'use strict'

const { test } = require('node:test')

test('quarantined parent', async (t) => {
  await t.test('is not fixed', () => {
    throw new Error('is not fixed')
  })
})
