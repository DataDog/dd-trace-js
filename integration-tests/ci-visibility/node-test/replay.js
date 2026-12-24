'use strict'

const { test } = require('node:test')

const { fail } = require('./lib/sum')

let runs = 0
test('is replayed', () => {
  if (runs++ < 2) fail(runs)
})
