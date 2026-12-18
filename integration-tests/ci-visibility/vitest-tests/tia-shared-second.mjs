import { describe, expect, test } from 'vitest'

import { sum } from './bad-sum'
import { SHARED_VALUE } from './tia-shared-constant.mjs'

describe('TIA shared second suite', () => {
  test('uses a cached shared constant and second source file', () => {
    expect(sum(SHARED_VALUE, 1)).to.equal(6)
  })
})
