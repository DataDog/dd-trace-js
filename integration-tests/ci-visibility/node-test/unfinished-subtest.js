'use strict'

const { test } = require('node:test')

test('times out', { timeout: 50 }, async (t) => {
  await t.test('is still running', () => new Promise(resolve => setTimeout(resolve, 1000)))
})
test('runs afterwards', () => {})
