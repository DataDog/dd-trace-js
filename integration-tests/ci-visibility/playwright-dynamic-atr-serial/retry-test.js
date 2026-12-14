'use strict'

const { test, expect } = require('@playwright/test')

const scenario = process.env.PLAYWRIGHT_SERIAL_SCENARIO

test.describe.serial('different budgets', () => {
  if (scenario === 'skipped-teardown-owner') {
    test.afterAll(() => {
      expect(true).toBe(false)
    })
  }

  if (scenario === 'nested-zero-prerequisite' || scenario === 'skipped-teardown-owner') {
    test.describe('explicit zero retries', () => {
      test.describe.configure({ retries: 0 })
      test('earlier short test', () => {})
    })
  } else if (scenario === 'skipped-prerequisite') {
    test.describe('explicit zero retries', () => {
      test.describe.configure({ retries: 0 })
      test.skip('earlier short test', () => {})
    })
  } else {
    test('earlier short test', () => {
      if (scenario === 'earlier-fails-on-retry') expect(test.info().retry).toBe(0)
      if (scenario === 'earlier-recovers-later-extends') expect(test.info().retry).toBeGreaterThan(0)
    })
  }

  async function runLaterTest () {
    const fastLater = scenario === 'earlier-recovers-later-extends' ||
      scenario === 'nested-zero-prerequisite' ||
      scenario === 'skipped-prerequisite'
    if (!fastLater && test.info().retry === 0) {
      await new Promise(resolve => setTimeout(resolve, 6000))
    }
    if (scenario === 'all-pass') return
    if (scenario === 'later-recovers' && test.info().retry > 0) return
    expect(true).toBe(false)
  }

  if (scenario === 'skipped-teardown-owner') {
    test.describe('retryable skipped teardown', () => {
      test.describe.configure({ retries: 1 })
      test.skip('later slow test', () => {})
    })
  } else if (scenario === 'screenshots') {
    test('later slow test', async ({ page }) => {
      await page.setContent('<h1>Serial retry</h1>')
      await runLaterTest()
    })
  } else {
    test('later slow test', runLaterTest)
  }
})
