'use strict'

const { after } = require('node:test')

after(() => {
  throw new Error('after hook failed')
})
