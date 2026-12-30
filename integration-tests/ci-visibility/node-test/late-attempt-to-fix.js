'use strict'

const { test } = require('node:test')

let attempts = 0

test('parent', async (t) => {
  if (attempts++ === 0) throw new Error('fails before the subtest')
  await t.test('late subtest', () => {})
})
