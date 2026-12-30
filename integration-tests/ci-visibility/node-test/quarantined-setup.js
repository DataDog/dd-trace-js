'use strict'

const { before, test } = require('node:test')

before(() => {
  throw new Error('setup failed')
})

test('quarantined', () => {})
