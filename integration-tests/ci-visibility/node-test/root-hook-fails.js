'use strict'

const { after, test } = require('node:test')

after(() => {
  throw new Error('root hook failed')
})

test('passes', () => {})
