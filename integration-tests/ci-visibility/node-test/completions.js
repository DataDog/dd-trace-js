'use strict'

const { describe, it, test } = require('node:test')

let runs = 0

test('flaky parent', async (t) => {
  const isFirstRun = runs++ === 0
  await t.test('flaky child', async (t) => {
    await t.test('grandchild', () => {
      if (isFirstRun) throw new Error('flaky')
    })
  })
  await describe('nested suite', () => {
    it('in a suite', () => {
      if (isFirstRun) throw new Error('flaky')
    })
  })
})
test('quarantined parent', async (t) => {
  await t.test('quarantined child', () => {
    throw new Error('always fails')
  })
})
test('stable parent', async (t) => {
  await t.test('stable child', () => {})
})
