'use strict'

const { test } = require('node:test')

let runs = 0

test('`flaky`', (t) => {
  if (runs++ === 0) {
    t.assert.snapshot('kept')
    t.assert.snapshot('discarded')
    throw new Error('flaky')
  }
  t.assert.snapshot('kept')
})
