'use strict'

const { dependencies } = require('../../packages/dd-trace/test/plugins/versions/package.json')
const { NODE_MAJOR } = require('../../version')

/**
 * @param {number} [nodeMajor]
 */
function getVitestVersions (nodeMajor = NODE_MAJOR) {
  return nodeMajor <= 18 ? ['1.6.0', '3.2.6'] : ['1.6.0', 'latest']
}

/**
 * @param {number} nodeMajor
 * @param {typeof process.env} env
 */
function getVitestBrowserConfig (nodeMajor, env) {
  const provider = env.VITEST_BROWSER_PROVIDER || 'playwright'
  const legacy = env.VITEST_BROWSER_LEGACY === '1' || nodeMajor <= 18
  const version = legacy
    ? '3.2.6'
    : dependencies[provider === 'webdriverio' ? '@vitest/browser-webdriverio' : 'vitest']
  return { provider, legacy, version }
}

module.exports = { getVitestBrowserConfig, getVitestVersions }
