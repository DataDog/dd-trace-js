import { describe, expect, it } from 'vitest'

describe('vitest vm jsdom', () => {
  it('runs in jsdom without leaking Datadog RUM cookies', () => {
    expect(typeof window).toBe('object')
    expect(typeof document).toBe('object')
    expect(process.env.VITEST_VM_POOL).toBe('1')
    expect(document.cookie).not.toContain('datadog-ci-visibility-test-execution-id')
  })
})
