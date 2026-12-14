'use strict'

const { test, expect } = require('@playwright/test')

test.describe.serial('efd runtime skip with atr sibling', () => {
  // eslint-disable-next-line no-empty-pattern
  test('new runtime skipped prerequisite', ({}, testInfo) => {
    if (testInfo.repeatEachIndex === 0 && testInfo.retry === 0) {
      test.skip(true, 'runtime skip on initial attempt')
    }
  })

  test('known failing sibling', () => {
    expect(true).toBe(false)
  })
})
