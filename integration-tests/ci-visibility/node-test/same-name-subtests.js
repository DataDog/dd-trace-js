'use strict'

const { test } = require('node:test')

test('parent', async (t) => {
  await t.test('group', async (t) => {
    await t.test('leaf', () => {})
  })
  await t.test('group', async (t) => {
    await t.test('leaf', () => {
      throw new Error('always fails')
    })
  })
})
