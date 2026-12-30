'use strict'

const { test } = require('node:test')

let runs = 0

test('parent', async (t) => {
  const isFirstRun = runs++ === 0
  await t.test('is skipped once', { skip: isFirstRun && 'not ready' }, () => {})
  await t.test('is always skipped', { skip: true }, () => {})
  if (isFirstRun) throw new Error('flaky')
})
