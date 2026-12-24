import { afterAll, aroundAll, describe, expect, test } from 'vitest'

afterAll(async () => {
  await import('./tia-teardown-after-all-source')
})

aroundAll(async (runSuite) => {
  await runSuite()
  await import('./tia-teardown-around-all-source')
})

describe('TIA teardown suite', () => {
  test('passes before the teardown imports its dependencies', () => {
    expect(1).to.equal(1)
  })
})
