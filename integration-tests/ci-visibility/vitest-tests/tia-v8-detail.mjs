import { describe, expect, test } from 'vitest'

import { pick } from './tia-v8-detail-source'

describe('TIA V8 detail suite', () => {
  test('calls a source function several times', () => {
    expect(pick(true)).to.equal('first')
    expect(pick(true)).to.equal('first')
    expect(pick(true)).to.equal('first')
  })
})
