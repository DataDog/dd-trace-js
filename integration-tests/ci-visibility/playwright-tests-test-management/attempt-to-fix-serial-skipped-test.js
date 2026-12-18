'use strict'

const { test, expect } = require('@playwright/test')

test.describe.serial('serial attempt to fix after failing test', () => {
  test('ordinary failing prerequisite', () => {
    expect(true).toBe(false)
  })

  // eslint-disable-next-line no-empty-pattern
  test('attempt to fix after failing prerequisite', ({}, testInfo) => {
    // Fail on the second Attempt to Fix retry clone (repeatEachIndex = 3) so the third clone must be skipped.
    if (testInfo.repeatEachIndex === 3) {
      expect(true).toBe(false)
    }
  })
})
