'use strict'

const { before } = require('node:test')

before(() => {
  throw new Error('before hook failed')
})
