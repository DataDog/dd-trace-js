import { expect, test } from 'vitest'

test('runs after a suite that failed to load', () => {
  expect(process.disconnectedInspectorSessions).toBe(1)
})
