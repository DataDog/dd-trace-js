'use strict'

const { test } = require('node:test')

test('never passes', () => {
  throw new Error('always')
})
