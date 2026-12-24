'use strict'

const { describe, it, test } = require('node:test')

const wait = () => new Promise(resolve => setTimeout(resolve, 100))

let runs = 0

test('uses snapshots', (t) => {
  t.assert.snapshot('value')
})

describe('concurrent', { concurrency: true }, () => {
  it('same name', () => {
    if (runs++ === 0) throw new Error('flaky')
  })
  it('same name', wait)
})
