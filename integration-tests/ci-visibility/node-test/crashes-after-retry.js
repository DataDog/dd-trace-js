'use strict'

const { test } = require('node:test')

let runs = 0

// This is not part of any test.
setTimeout(() => {
  throw new Error('crashed outside of any test')
}, 500)

test('recovers', () => {
  if (runs++ === 0) throw new Error('flaky')
})
