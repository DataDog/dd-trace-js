'use strict'

const { test } = require('node:test')

let fixRuns = 0

test('quarantined', () => {
  throw new Error('quarantined failure')
})
test('quarantined parent', async (t) => {
  await t.test('child', () => {
    throw new Error('child failure')
  })
})
test('disabled', () => {
  // eslint-disable-next-line no-console
  console.error('DISABLED TEST RAN')
  throw new Error('disabled failure')
})
test('fixed', () => {})
test('not fixed', () => {
  if (++fixRuns === 2) throw new Error('still flaky')
})
