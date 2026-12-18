'use strict'

const { test, expect } = require('@playwright/test')

test.describe('attempt to fix', () => {
  // eslint-disable-next-line no-empty-pattern
  test('should attempt to fix failed test', async ({}, testInfo) => {
    let textToAssert

    if (process.env.SHOULD_ALWAYS_PASS) {
      textToAssert = 'Hello World'
    } else if (process.env.SHOULD_FAIL_SOMETIMES) {
      // Fail on the first Attempt to Fix retry (repeatEachIndex = 2); subsequent retries must not run.
      if (testInfo.repeatEachIndex === 2) {
        throw new Error('Hello Warld')
      }
      textToAssert = 'Hello World'
    } else {
      textToAssert = 'Hello Warld'
    }

    expect(textToAssert).toBe('Hello World')
  })

  test('should attempt to fix passed test', async () => {
    expect(true).toBe(true)
  })
})

if (process.env.SHOULD_INCLUDE_FLAKY_TEST) {
  test('flaky test is retried without attempt to fix', async ({ page }, testInfo) => {
    await page.goto(process.env.PW_BASE_URL)

    await expect(page.locator('.hello-world')).toHaveText([
      testInfo.retry === 0 ? 'Hello Warld' : 'Hello World',
    ])
  })
}

if (process.env.SHOULD_INCLUDE_SKIPPED_TEST) {
  test.skip('skipped disabled attempt to fix', () => {
    throw new Error('SHOULD NOT BE EXECUTED')
  })
}
