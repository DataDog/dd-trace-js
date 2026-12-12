'use strict'

const { test, expect } = require('@playwright/test')

test.describe.serial('serial attempt to fix with atr sibling', () => {
  // eslint-disable-next-line no-empty-pattern
  test('attempt to fix prerequisite', ({}, testInfo) => {
    // Fail only on the last scheduled Attempt to Fix clone (repeatEachIndex = ATTEMPT_TO_FIX_NUM_RETRIES + 1).
    if (testInfo.repeatEachIndex === 4) {
      expect(true).toBe(false)
    }
  })

  test('later failing sibling', () => {
    expect(true).toBe(false)
  })
})
