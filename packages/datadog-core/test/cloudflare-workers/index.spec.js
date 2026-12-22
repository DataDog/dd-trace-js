'use strict'

const assert = require('node:assert/strict')

const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire').noPreserveCache()

require('../../../dd-trace/test/setup/core')

describe('cloudflare-workers', () => {
  let original

  beforeEach(() => {
    original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  })

  afterEach(() => {
    // Older Node.js versions have no navigator.
    if (original) {
      Object.defineProperty(globalThis, 'navigator', original)
    } else {
      Reflect.deleteProperty(globalThis, 'navigator')
    }
  })

  for (const [navigator, expected] of [
    [{ userAgent: 'Cloudflare-Workers' }, true],
    [{ userAgent: 'Node.js/24' }, false],
    [undefined, false],
  ]) {
    it(`detects ${expected ? 'Workers' : 'other runtimes'} with the user agent ${navigator?.userAgent}`, () => {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: navigator })

      assert.strictEqual(proxyquire('../../src/cloudflare-workers', {}).IS_CLOUDFLARE_WORKERS, expected)
    })
  }
})
