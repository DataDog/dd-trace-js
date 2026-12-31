import { expect, test } from 'vitest'

test('runs after a suite that failed to load', () => {
  expect(1 + 2).toBe(3)
})
