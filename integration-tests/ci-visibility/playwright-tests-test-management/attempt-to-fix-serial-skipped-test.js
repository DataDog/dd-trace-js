'use strict'

const { test, expect } = require('@playwright/test')

test.describe.serial('serial attempt to fix after failing test', () => {
  test('ordinary failing prerequisite', () => {
    expect(true).toBe(false)
  })

  // eslint-disable-next-line no-empty-pattern
  test('attempt to fix after failing prerequisite', ({}, testInfo) => {
    // Fail on the second Attempt to Fix retry clone (repeatEachIndex = 3) unless SHOULD_ALWAYS_PASS is set.
    if (process.env.SHOULD_ALWAYS_PASS !== '1' && testInfo.repeatEachIndex === 3) {
      expect(true).toBe(false)
    }
  })
})
