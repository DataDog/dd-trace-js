// @vitest-environment tia-custom
import { expect, test } from 'vitest'

test('uses a value computed by a custom VM environment', () => {
  expect(globalThis.customEnvironmentSum).toBe(3)
})
