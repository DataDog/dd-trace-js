import { describe, it, expect } from 'vitest'

import { triple } from './src/external.mjs'

describe('external module', () => {
  it('runs a module that Vitest leaves to Node.js', () => {
    expect(triple(2)).toBe(6)
  })
})
