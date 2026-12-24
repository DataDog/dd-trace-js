'use strict'

const { describe, it } = require('node:test')

const wait = () => new Promise(resolve => setTimeout(resolve, 100))

let runs = 0

describe('concurrent', { concurrency: true }, () => {
  it('same name', async (t) => {
    t.assert.snapshot('of the flaky test')
    await wait()
    if (runs++ === 0) throw new Error('flaky')
  })
  it('same name', (t) => {
    t.assert.snapshot('of the finished test')
  })
})
