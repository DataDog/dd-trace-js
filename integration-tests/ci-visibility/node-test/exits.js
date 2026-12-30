'use strict'

const { test } = require('node:test')

test('finishes', () => {})
test('exits', () => {
  process.exit(7)
})
