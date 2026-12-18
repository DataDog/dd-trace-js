import { expect, test } from 'vitest'

let attempt = 0
const passAttempt = Number(process.env.EFD_PASS_ATTEMPT || 0)
const failAttempt = Number(process.env.EFD_FAIL_ATTEMPT || 0)

test('EFD retries', () => {
  const currentAttempt = ++attempt
  if (failAttempt > 0) {
    expect(currentAttempt).not.toBe(failAttempt)
    return
  }
  expect(currentAttempt).toBe(passAttempt)
})
