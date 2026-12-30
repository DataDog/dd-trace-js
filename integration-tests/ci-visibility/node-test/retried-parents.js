'use strict'

const { before, describe, it, test } = require('node:test')

let subtestRuns = 0
let suiteRuns = 0

test('parent', async (t) => {
  await t.test('only passes once', () => {
    if (subtestRuns++ > 0) throw new Error('fails afterwards')
  })
})
test('parent of a suite', async () => {
  await describe('nested', () => {
    before(() => {
      if (suiteRuns++ === 0) throw new Error('only fails once')
    })
    it('passes', () => {})
  })
})
