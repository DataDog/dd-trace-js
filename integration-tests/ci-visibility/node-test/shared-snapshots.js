'use strict'

const { describe, it } = require('node:test')

const wait = () => new Promise(resolve => setTimeout(resolve, 100))

describe('concurrent', { concurrency: true }, () => {
  it('same name', (t) => {
    t.assert.snapshot('first')
    if (process.env.IS_FLAKY) throw new Error('flaky')
  })
  it('same name', async (t) => {
    t.assert.snapshot('second')
    await wait()
    t.assert.snapshot('third')
  })
})
