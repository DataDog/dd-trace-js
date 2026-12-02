'use strict'

const assert = require('node:assert/strict')

const { describe, it } = require('mocha')

require('../../setup/core')

const urlFilter = require('../../../src/plugins/util/urlfilter')

describe('plugins/util/urlfilter', () => {
  it('should apply a global regex in a blocklist consistently across calls', () => {
    const filter = urlFilter.getFilter({ blocklist: [/\/health/g] })

    for (let i = 0; i < 4; i++) {
      assert.strictEqual(filter('http://localhost/health'), false)
    }
  })

  it('should apply a sticky regex in a blocklist consistently across calls', () => {
    const filter = urlFilter.getFilter({ blocklist: /^http:\/\/localhost\/health/y })

    for (let i = 0; i < 4; i++) {
      assert.strictEqual(filter('http://localhost/health'), false)
    }
  })

  it('should apply a global regex in an allowlist consistently across calls', () => {
    const filter = urlFilter.getFilter({ allowlist: /\/api/g })

    for (let i = 0; i < 4; i++) {
      assert.strictEqual(filter('http://localhost/api/users'), true)
    }
  })

  it('should keep matching plain strings, regexes and functions', () => {
    const filter = urlFilter.getFilter({
      allowlist: ['http://localhost/a', /\/b/],
      blocklist: [uri => uri.endsWith('/skip')],
    })

    assert.strictEqual(filter('http://localhost/a'), true)
    assert.strictEqual(filter('http://localhost/b'), true)
    assert.strictEqual(filter('http://localhost/b/skip'), false)
    assert.strictEqual(filter('http://localhost/c'), false)
  })
})
