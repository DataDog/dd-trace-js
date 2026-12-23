'use strict'

const { describe, it, test } = require('node:test')

const { fail } = require('./lib/sum')

/** @param {number} delay */
function failTwice (delay) {
  let runs = 0
  return async () => {
    await new Promise(resolve => setTimeout(resolve, delay))
    if (runs++ < 2) fail(runs)
  }
}

describe('concurrent', { concurrency: true }, () => {
  it('first', failTwice(5))
  it('second', failTwice(10))
})
test('afterwards', failTwice(0))
