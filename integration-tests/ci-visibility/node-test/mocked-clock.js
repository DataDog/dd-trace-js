'use strict'

const { after, before, describe, it } = require('node:test')

const { now } = Date

describe('suite', () => {
  before(() => {
    Date.now = () => 1
  })
  after(() => {
    Date.now = now
  })
  it('passes', () => {})
})
