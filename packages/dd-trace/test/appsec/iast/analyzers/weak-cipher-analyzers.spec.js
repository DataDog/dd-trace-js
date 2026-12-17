'use strict'

const assert = require('node:assert/strict')

const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

const weakCipherAnalyzer = require('../../../../src/appsec/iast/analyzers/weak-cipher-analyzer')
const { prepareTestServerForIast } = require('../utils')

describe('weak-cipher-analyzer', () => {
  const VULNERABLE_CIPHER = 'des-ede-cbc'
  const NON_VULNERABLE_CIPHER = 'sha512'

  weakCipherAnalyzer.configure(true)

  it('should subscribe to crypto hashing channel', () => {
    assert.strictEqual(weakCipherAnalyzer._subscriptions.length, 1)
    assert.strictEqual(weakCipherAnalyzer._subscriptions[0]._channel.name, 'datadog:crypto:cipher:start')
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

  describe('DD_IAST_WEAK_CIPHER_ALGORITHMS', () => {
    function configure (ciphers) {
      const tracerConfig = { iast: { DD_IAST_WEAK_CIPHER_ALGORITHMS: ciphers } }
      weakCipherAnalyzer.configure({ enabled: true, tracerConfig })
    }

    afterEach(() => configure(undefined))

    it('should replace the default list with the configured one', () => {
      configure(['aes-128-gcm'])

      assert.strictEqual(weakCipherAnalyzer._isVulnerable('AES-128-GCM'), true)
      assert.strictEqual(weakCipherAnalyzer._isVulnerable(VULNERABLE_CIPHER), false)
    })

    it('should keep the default list when the configured list is empty', () => {
      configure([])

      assert.strictEqual(weakCipherAnalyzer._isVulnerable(VULNERABLE_CIPHER), true)
      assert.strictEqual(weakCipherAnalyzer._isVulnerable('aes-128-gcm'), false)
    })

    it('should restore the default list when IAST is enabled again without the setting', () => {
      configure(['aes-128-gcm'])
      configure(undefined)

      assert.strictEqual(weakCipherAnalyzer._isVulnerable(VULNERABLE_CIPHER), true)
      assert.strictEqual(weakCipherAnalyzer._isVulnerable('aes-128-gcm'), false)
    })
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

  describe('with DD_IAST_WEAK_CIPHER_ALGORITHMS', () => {
    beforeEach(() => {
      process.env.DD_IAST_WEAK_CIPHER_ALGORITHMS = 'AES-256-CBC'
    })

    afterEach(() => {
      delete process.env.DD_IAST_WEAK_CIPHER_ALGORITHMS
    })

    prepareTestServerForIast('full feature', (testThatRequestHasVulnerability, testThatRequestHasNoVulnerability) => {
      testThatRequestHasVulnerability(() => {
        const crypto = require('crypto')
        crypto.createCipheriv('aes-256-cbc', crypto.randomBytes(32), crypto.randomBytes(16))
      }, 'WEAK_CIPHER', { occurrences: 1 }, undefined, undefined, 'should report a configured cipher')

      testThatRequestHasNoVulnerability(() => {
        require('crypto').createCipheriv(VULNERABLE_CIPHER, '1111111111111111', 'abcdefgh')
      }, 'WEAK_CIPHER', undefined, 'should not report a default cipher that is not configured')
    })
  })
})
