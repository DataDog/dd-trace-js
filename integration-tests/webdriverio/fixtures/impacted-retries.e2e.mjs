import assert from 'node:assert/strict'

describe('WebdriverIO impacted tests', () => {
  it('changes', () => {
    assert.strictEqual(1 + 2, 3)
  })

  it('stays unchanged', () => {
    assert.strictEqual(2 + 2, 4)
  })
})
