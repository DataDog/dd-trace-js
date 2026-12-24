// @vitest-environment ./ci-visibility/vitest-tests/tia-custom-vm-env.mjs
import { expect, test } from 'vitest'

test('runs with a custom VM environment', () => {
  expect(1 + 2).toBe(3)
})
