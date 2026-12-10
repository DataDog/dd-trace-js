'use strict'

const assert = require('node:assert/strict')

const { channel } = require('dc-polyfill')
const { after, before, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

const weakCipherAnalyzer = require('../../../../src/appsec/iast/analyzers/weak-cipher-analyzer')
const { prepareTestServerForIast } = require('../utils')

describe('weak-cipher-analyzer', () => {
  const VULNERABLE_CIPHER = 'des-ede-cbc'
  const NON_VULNERABLE_CIPHER = 'sha512'

  before(() => weakCipherAnalyzer.configure(true))
  after(() => weakCipherAnalyzer.configure(false))

  it('should subscribe to crypto cipher channel', () => {
    assert.strictEqual(channel('datadog:crypto:cipher:start').hasSubscribers, true)
  })

  it('should not detect vulnerability when no algorithm', () => {
    const isVulnerable = weakCipherAnalyzer._isVulnerable()
    assert.strictEqual(isVulnerable, false)
  })

  it('should not detect vulnerability when no vulnerable algorithm', () => {
    const isVulnerable = weakCipherAnalyzer._isVulnerable(NON_VULNERABLE_CIPHER)
    assert.strictEqual(isVulnerable, false)
  })

  it('should detect vulnerability with different casing in algorithm word', () => {
    const isVulnerable = weakCipherAnalyzer._isVulnerable(VULNERABLE_CIPHER)
    const isVulnerableInLowerCase = weakCipherAnalyzer._isVulnerable(VULNERABLE_CIPHER.toLowerCase())
    const isVulnerableInUpperCase = weakCipherAnalyzer._isVulnerable(VULNERABLE_CIPHER.toUpperCase())
    assert.strictEqual(isVulnerable, true)
    assert.strictEqual(isVulnerableInLowerCase, true)
    assert.strictEqual(isVulnerableInUpperCase, true)
  })

  describe('OpenSSL aliases and OIDs', () => {
    // OpenSSL 3 resolves these names to DES, 3DES, RC2, RC4 and Blowfish ciphers.
    const aliases = [
      'desx', 'desx-cbc', 'id-smime-alg-CMS3DESwrap',
      'bf', 'bf-cbc', 'bf-cfb', 'bf-ecb', 'bf-ofb',
      '1.3.14.3.2.6', '1.3.14.3.2.7', '1.3.14.3.2.8', '1.3.14.3.2.9',
      '1.3.14.3.2.17', '1.2.840.113549.3.7', '1.2.840.113549.1.9.16.3.6',
      '1.2.840.113549.3.2', '1.2.840.113549.3.4', '1.3.6.1.4.1.3029.1.2',
    ]
    for (const algorithm of aliases) {
      it(`should detect vulnerability for ${algorithm}`, () => {
        assert.strictEqual(weakCipherAnalyzer._isVulnerable(algorithm), true)
      })
    }

    // Ciphers that are not weak today must not be reported, even if they are not quantum-safe.
    const notWeak = ['aes-128-gcm', 'aes-192-cbc', 'aes-256-cbc', 'aes-128-ecb', 'chacha20-poly1305', 'seed-cbc']
    for (const algorithm of notWeak) {
      it(`should not detect vulnerability for ${algorithm}`, () => {
        assert.strictEqual(weakCipherAnalyzer._isVulnerable(algorithm), false)
      })
    }
  })

  it('should report "WEAK_CIPHER" vulnerability', () => {
    const addVulnerability = sinon.stub()
    const iastContext = {
      rootSpan: {
        context () {
          return {
            toSpanId () {
              return '123'
            },
          }
        },
      },
    }
    const ProxyAnalyzer = proxyquire('../../../../src/appsec/iast/analyzers/vulnerability-analyzer', {
      '../iast-context': {
        getIastContext: () => iastContext,
      },
      '../overhead-controller': { hasQuota: () => true },
      '../vulnerability-reporter': { addVulnerability },
    })
    const proxiedWeakCipherAnalyzer = proxyquire('../../../../src/appsec/iast/analyzers/weak-cipher-analyzer',
      {
        './vulnerability-analyzer': ProxyAnalyzer,
      })
    proxiedWeakCipherAnalyzer.analyze(VULNERABLE_CIPHER)
    sinon.assert.calledOnce(addVulnerability)
    sinon.assert.calledWithMatch(addVulnerability, {}, { type: 'WEAK_CIPHER' })
  })

  prepareTestServerForIast('full feature', (testThatRequestHasVulnerability) => {
    testThatRequestHasVulnerability(() => {
      const crypto = require('crypto')
      const key = '1111111111111111'
      const iv = 'abcdefgh'
      crypto.createCipheriv(VULNERABLE_CIPHER, key, iv)
    }, 'WEAK_CIPHER', { occurrences: 1 })
  })
})
