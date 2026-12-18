import { describe, expect, test } from 'vitest'

import { sum } from './sum'
import { SHARED_VALUE } from './tia-shared-constant.mjs'

describe('TIA shared first suite', () => {
  test('uses a cached shared constant and first source file', () => {
    expect(sum(SHARED_VALUE, 1)).to.equal(6)
  })
})
