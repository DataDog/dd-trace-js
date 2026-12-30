'use strict'

const { mock } = require('node:test')

describe('mocha', () => {
  it('uses the mocks of node:test', () => {
    const mocked = mock.fn()
    mocked()
  })
})
