'use strict'

const { after, describe, it } = require('node:test')

describe('suite', () => {
  after(() => {
    throw new Error('suite hook failed')
  })
  it('fails', () => {
    throw new Error('test failed')
  })
})
