'use strict'

const { test, expect } = require('@playwright/test')

let initialized = false

/** @param {string} member */
async function runOriginalSlowly (member) {
  if (process.env.SLOW_SERIAL_MEMBER === member && test.info().repeatEachIndex === 0) {
    await new Promise(resolve => setTimeout(resolve, 5500))
  }
}

test.describe.serial('serial', () => {
  test('prerequisite', async () => {
    await runOriginalSlowly('prerequisite')
    const round = test.info().repeatEachIndex
    if ((process.env.FAIL_SERIAL_ORIGINAL && round === 0) ||
      (process.env.SERIAL_MIDDLE_OUTCOME && (round !== 1 || process.env.SERIAL_MIDDLE_OUTCOME === 'skip'))) {
      throw new Error('fail before the dependent starts')
    }
    initialized = true
  })
  test.describe('nested', () => {
    test('dependent', async () => {
      await runOriginalSlowly('dependent')
      expect(initialized).toBe(true)
      if (process.env.SERIAL_MIDDLE_OUTCOME === 'fail') throw new Error('failed dependent')
    })
  })
  if (process.env.STATIC_SERIAL_SKIP) {
    test.skip('skipped sibling', () => { throw new Error('must not run') })
  }
})

test('independent', () => {
  expect(1 + 1).toBe(2)
})
