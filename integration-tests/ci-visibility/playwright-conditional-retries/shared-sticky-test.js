'use strict'

const { test } = require('@playwright/test')

test('retries with shared sticky project rules', () => {
  throw new Error('retryable failure')
})
