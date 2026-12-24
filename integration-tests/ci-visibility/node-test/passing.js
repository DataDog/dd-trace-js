'use strict'

const { test } = require('node:test')

const { sum } = require('./lib/sum')

test('adds', () => {
  sum(1, 2)
})
