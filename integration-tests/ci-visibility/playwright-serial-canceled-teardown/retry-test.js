'use strict'

const { test, expect } = require('@playwright/test')

test.describe.serial('canceled teardown', () => {
  test.afterAll(() => {
    expect(true).toBe(false)
  })

  test('passing prerequisite', () => {})

  test.skip('teardown owner', () => {})
})

test.describe('hits max failures', () => {
  test.describe.configure({ retries: 0 })

  test('triggers max failures', () => {
    expect(true).toBe(false)
  })
})
