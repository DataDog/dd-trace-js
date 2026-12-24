'use strict'

const { test } = require('node:test')

test('outer', async (t) => {
  await t.test('middle', async (t) => {
    await t.test('inner', () => {})
  })
})
