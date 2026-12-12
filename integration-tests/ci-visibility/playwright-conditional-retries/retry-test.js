'use strict'

const { test } = require('@playwright/test')

test.describe('conditional retries', () => {
  test.describe.configure({ retries: [{ count: 2, condition: /retryable/ }] })

  test('retries matching error', () => {
    throw new Error('retryable failure')
  })

  test('does not retry non-matching error', () => {
    throw new Error('fatal failure')
  })
})

test.describe('sticky conditional retries', () => {
  test.describe.configure({ retries: [{ count: 2, condition: /^Error: retryable/y }] })

  test('retries sticky matching error', () => {
    throw new Error('retryable failure')
  })
})
