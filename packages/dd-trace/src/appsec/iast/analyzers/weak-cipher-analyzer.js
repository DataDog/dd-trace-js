'use strict'
const { WEAK_CIPHER } = require('../vulnerabilities')
const Analyzer = require('./vulnerability-analyzer')

const INSECURE_CIPHERS = new Set([
  'des', 'des-cbc', 'des-cfb', 'des-cfb1', 'des-cfb8', 'des-ecb', 'des-ede', 'des-ede-cbc', 'des-ede-cfb',
  'des-ede-ecb', 'des-ede-ofb', 'des-ede3', 'des-ede3-cbc', 'des-ede3-cfb', 'des-ede3-cfb1', 'des-ede3-cfb8',
  'des-ede3-ecb', 'des-ede3-ofb', 'des-ofb', 'des3', 'des3-wrap', 'id-smime-alg-CMS3DESwrap', 'desx', 'desx-cbc',
  'rc2', 'rc2-128', 'rc2-40', 'rc2-40-cbc', 'rc2-64', 'rc2-64-cbc', 'rc2-cbc', 'rc2-cfb', 'rc2-ecb', 'rc2-ofb',
  'blowfish', 'bf', 'bf-cbc', 'bf-cfb', 'bf-ecb', 'bf-ofb',
  'rc4', 'rc4-40', 'rc4-hmac-md5',
  '1.3.14.3.2.6', '1.3.14.3.2.7', '1.3.14.3.2.8', '1.3.14.3.2.9', // DES
  '1.3.14.3.2.17', '1.2.840.113549.3.7', '1.2.840.113549.1.9.16.3.6', // 3DES
  '1.2.840.113549.3.2', // RC2
  '1.2.840.113549.3.4', // RC4
  '1.3.6.1.4.1.3029.1.2', // Blowfish
].map(algorithm => algorithm.toLowerCase()))

class WeakCipherAnalyzer extends Analyzer {
  #ciphers = INSECURE_CIPHERS

  constructor () {
    super(WEAK_CIPHER)
  }

  configure (config) {
    if (config?.tracerConfig) {
      const ciphers = config.tracerConfig.iast.DD_IAST_WEAK_CIPHER_ALGORITHMS
      this.#ciphers = ciphers?.length ? new Set(ciphers) : INSECURE_CIPHERS
    }
    super.configure(config)
  }

  onConfigure () {
    this.addSub('datadog:crypto:cipher:start', ({ algorithm }) => this.analyze(algorithm))
  }

  _isVulnerable (algorithm) {
    if (algorithm && typeof algorithm === 'string') {
      return this.#ciphers.has(algorithm.toLowerCase())
    }
    return false
  }
}

module.exports = new WeakCipherAnalyzer()
