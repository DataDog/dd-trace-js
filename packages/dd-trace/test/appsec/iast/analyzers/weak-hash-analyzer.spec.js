'use strict'

/* eslint n/no-unsupported-features/node-builtins: ['error', { ignores: ['crypto.hash'] }] */

const assert = require('node:assert/strict')
const path = require('node:path')

const { afterEach, before, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

const weakHashAnalyzer = require('../../../../src/appsec/iast/analyzers/weak-hash-analyzer')
const { prepareTestServerForIast, testOutsideRequestHasVulnerability } = require('../utils')

describe('weak-hash-analyzer', () => {
  const VULNERABLE_ALGORITHM = 'sha1'
  const NON_VULNERABLE_ALGORITHM = 'sha512'

  weakHashAnalyzer.configure(true)

  it('should subscribe to crypto hashing channel', () => {
    assert.strictEqual(weakHashAnalyzer._subscriptions.length, 1)
    assert.strictEqual(weakHashAnalyzer._subscriptions[0]._channel.name, 'datadog:crypto:hashing:start')
  })

  it('should not detect vulnerability when no algorithm', () => {
    const isVulnerable = weakHashAnalyzer._isVulnerable()
    assert.strictEqual(isVulnerable, false)
  })

  it('should not detect vulnerability when no vulnerable algorithm', () => {
    const isVulnerable = weakHashAnalyzer._isVulnerable(NON_VULNERABLE_ALGORITHM)
    assert.strictEqual(isVulnerable, false)
  })

  it('should detect vulnerability with different casing in algorithm word', () => {
    const isVulnerable = weakHashAnalyzer._isVulnerable(VULNERABLE_ALGORITHM)
    const isVulnerableInLowerCase = weakHashAnalyzer._isVulnerable(VULNERABLE_ALGORITHM.toLowerCase())
    const isVulnerableInUpperCase = weakHashAnalyzer._isVulnerable(VULNERABLE_ALGORITHM.toUpperCase())
    assert.strictEqual(isVulnerable, true)
    assert.strictEqual(isVulnerableInLowerCase, true)
    assert.strictEqual(isVulnerableInUpperCase, true)
  })

  describe('OpenSSL aliases and OIDs', () => {
    // OpenSSL 3 resolves these names to SHA-1, MD5 and MD4.
    for (const algorithm of ['SHA-1', 'sha-1', '1.3.14.3.2.26', '1.2.840.113549.2.5', '1.2.840.113549.2.4']) {
      it(`should detect vulnerability for ${algorithm}`, () => {
        assert.strictEqual(weakHashAnalyzer._isVulnerable(algorithm), true)
      })
    }

    // Hashes that are not weak today must not be reported, even if they are not quantum-safe.
    for (const algorithm of ['sha224', 'sha256', 'SHA-256', 'sha512-256', 'sha3-256', 'ripemd160', 'blake2b512']) {
      it(`should not detect vulnerability for ${algorithm}`, () => {
        assert.strictEqual(weakHashAnalyzer._isVulnerable(algorithm), false)
      })
    }
  })

  describe('DD_IAST_WEAK_HASH_ALGORITHMS', () => {
    function configure (algorithms) {
      const tracerConfig = { iast: { DD_IAST_WEAK_HASH_ALGORITHMS: algorithms } }
      weakHashAnalyzer.configure({ enabled: true, tracerConfig })
    }

    afterEach(() => configure(undefined))

    it('should replace the default list with the configured one', () => {
      configure(['sha256'])

      assert.strictEqual(weakHashAnalyzer._isVulnerable('SHA256'), true)
      assert.strictEqual(weakHashAnalyzer._isVulnerable(VULNERABLE_ALGORITHM), false)
    })

    it('should keep the default list when the configured list is empty', () => {
      configure([])

      assert.strictEqual(weakHashAnalyzer._isVulnerable(VULNERABLE_ALGORITHM), true)
      assert.strictEqual(weakHashAnalyzer._isVulnerable('sha256'), false)
    })

    it('should restore the default list when IAST is enabled again without the setting', () => {
      configure(['sha256'])
      configure(undefined)

      assert.strictEqual(weakHashAnalyzer._isVulnerable(VULNERABLE_ALGORITHM), true)
      assert.strictEqual(weakHashAnalyzer._isVulnerable('sha256'), false)
    })
  })

  it('should report "WEAK_HASH" vulnerability', () => {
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
    const proxiedWeakHashAnalyzer = proxyquire('../../../../src/appsec/iast/analyzers/weak-hash-analyzer',
      {
        './vulnerability-analyzer': ProxyAnalyzer,
      })
    proxiedWeakHashAnalyzer.analyze(VULNERABLE_ALGORITHM)
    sinon.assert.calledOnce(addVulnerability)
    sinon.assert.calledWithMatch(addVulnerability, {}, { type: 'WEAK_HASH' })
  })

  describe('some locations should be excluded', () => {
    let locationPrefix

    before(() => {
      if (process.platform === 'win32') {
        locationPrefix = 'C:\\path\\to\\project'
      } else {
        locationPrefix = '/path/to/project'
      }
    })

    it('redlock', () => {
      const location = {
        path: path.join(locationPrefix, 'node_modules', 'redlock', 'dist', 'cjs'),
        line: 183,
      }
      assert.strictEqual(weakHashAnalyzer._isExcluded(location), true)
    })

    it('etag', () => {
      const location = {
        path: path.join(locationPrefix, 'node_modules', 'etag', 'index.js'),
        line: 47,
      }
      assert.strictEqual(weakHashAnalyzer._isExcluded(location), true)
    })

    it('websocket-server', () => {
      const location = {
        path: path.join(locationPrefix, 'node_modules', 'ws', 'lib', 'websocket-server.js'),
        line: 371,
      }
      assert.strictEqual(weakHashAnalyzer._isExcluded(location), true)
    })

    it('mysql 41 authentication mechanism', () => {
      const location = {
        path: path.join(locationPrefix, 'node_modules', 'mysql2', 'lib', 'auth_41.js'),
        line: 30,
      }
      assert.strictEqual(weakHashAnalyzer._isExcluded(location), true)
    })

    it('@micro-orm hash for keys', () => {
      const location = {
        path: path.join(locationPrefix, 'node_modules', '@mikro-orm', 'core', 'utils', 'Utils.js'),
        line: 30,
      }
      assert.strictEqual(weakHashAnalyzer._isExcluded(location), true)
    })

    it('mongodb host address hash', () => {
      const location = {
        path: path.join(locationPrefix, 'node_modules', 'mongodb', 'lib', 'core', 'connection', 'connection.js'),
        line: 137,
      }
      assert.strictEqual(weakHashAnalyzer._isExcluded(location), true)
    })

    it('sqreen package list fingerprint', () => {
      const location = {
        path: path.join(locationPrefix, 'node_modules', 'sqreen', 'lib', 'package-reader', 'index.js'),
        line: 135,
      }
      assert.strictEqual(weakHashAnalyzer._isExcluded(location), true)
    })

    it('pusher request body fingerprint', () => {
      const location = {
        path: path.join(locationPrefix, 'node_modules', 'pusher', 'lib', 'utils.js'),
        line: 23,
      }
      assert.strictEqual(weakHashAnalyzer._isExcluded(location), true)
    })

    it('undefined location', () => {
      const location = undefined
      assert.strictEqual(weakHashAnalyzer._isExcluded(location), false)
    })
  })

  describe('full feature', () => {
    prepareTestServerForIast('inside request', (testThatRequestHasVulnerability, testThatRequestHasNoVulnerability) => {
      testThatRequestHasVulnerability(() => {
        const crypto = require('crypto')
        crypto.createHash(VULNERABLE_ALGORITHM)
      }, 'WEAK_HASH')

      const description = 'should have WEAK_HASH vulnerability for crypto.hash()'
      if (typeof require('node:crypto').hash === 'function') {
        testThatRequestHasVulnerability(() => {
          require('node:crypto').hash(VULNERABLE_ALGORITHM, 'data')
        }, 'WEAK_HASH', undefined, undefined, undefined, description)
      } else {
        it(description, function () {
          // crypto.hash() exists since Node.js 20.12.0 and 21.7.0.
          this.skip()
        })
      }

      describe('when the request takes the full trace timeout', () => {
        let clock

        beforeEach(() => {
          clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        })

        afterEach(() => clock.restore())

        async function elapseTraceTimeout () {
          const requestClock = clock
          await requestClock.tickAsync(1000)
          requestClock.restore()
        }

        testThatRequestHasVulnerability(async () => {
          await elapseTraceTimeout()
          require('node:crypto').createHash(VULNERABLE_ALGORITHM)
        }, 'WEAK_HASH')

        testThatRequestHasNoVulnerability(elapseTraceTimeout, 'WEAK_HASH')
      })
    })

    describe('outside request', () => {
      testOutsideRequestHasVulnerability(() => {
        const crypto = require('crypto')
        crypto.createHash(VULNERABLE_ALGORITHM)
      }, 'WEAK_HASH')
    })

    describe('with DD_IAST_WEAK_HASH_ALGORITHMS', () => {
      beforeEach(() => {
        process.env.DD_IAST_WEAK_HASH_ALGORITHMS = 'SHA256'
      })

      afterEach(() => {
        delete process.env.DD_IAST_WEAK_HASH_ALGORITHMS
      })

      prepareTestServerForIast('inside request', (
        testThatRequestHasVulnerability,
        testThatRequestHasNoVulnerability
      ) => {
        testThatRequestHasVulnerability(() => {
          require('node:crypto').createHash('sha256')
        }, 'WEAK_HASH', undefined, undefined, undefined, 'should report a configured algorithm')

        testThatRequestHasNoVulnerability(() => {
          require('node:crypto').createHash(VULNERABLE_ALGORITHM)
        }, 'WEAK_HASH', undefined, 'should not report a default algorithm that is not configured')
      })
    })
  })
})
