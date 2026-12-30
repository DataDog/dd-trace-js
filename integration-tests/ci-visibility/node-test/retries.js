'use strict'

const { describe, it, test } = require('node:test')

let flakyRuns = 0
let nestedRuns = 0
let timeoutRuns = 0
let groupRuns = 0

test('eventually passes', () => {
  if (flakyRuns++ < 2) throw new Error('flaky')
})
test('retries its subtests', async (t) => {
  await t.test('subtest', () => {
    if (nestedRuns++ === 0) throw new Error('flaky subtest')
  })
})
test('times out once', { timeout: 100 }, async () => {
  if (timeoutRuns++ === 0) await new Promise(resolve => setTimeout(resolve, 500))
})
describe('concurrent', { concurrency: true }, () => {
  it('flaky', async () => {
    await new Promise(resolve => setTimeout(resolve, 5))
    if (groupRuns++ === 0) throw new Error('flaky')
  })
  it('stable', () => new Promise(resolve => setTimeout(resolve, 5)))
})
