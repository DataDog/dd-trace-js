'use strict'

const { describe, it } = require('node:test')

describe.skip('skipped', () => {
  it('does not run', () => {})
})
