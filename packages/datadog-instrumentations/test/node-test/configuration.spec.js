'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')

const { channel } = require('dc-polyfill')

const { assertObjectContains } = require('../../../../integration-tests/helpers')
const { fetchConfiguration, getSuiteConfiguration } = require('../../src/node-test/configuration')

const repositoryRoot = path.join(__dirname, '../../../..')
const suiteFiles = [__filename]
const testSuite = 'packages/datadog-instrumentations/test/node-test/configuration.spec.js'

describe('node:test configuration', () => {
  let subscriptions

  beforeEach(() => {
    subscriptions = []
  })

  afterEach(() => {
    for (const [ch, onMessage] of subscriptions) ch.unsubscribe(onMessage)
  })

  /**
   * @param {string} name
   * @param {object} response
   */
  function respond (name, response) {
    const ch = channel(`ci:node-test:${name}`)
    const onMessage = ({ onDone }) => onDone(response)
    ch.subscribe(onMessage)
    subscriptions.push([ch, onMessage])
  }

  function fetch () {
    return fetchConfiguration({ frameworkVersion: '24.0.0', suiteFiles, isTestImpactAnalysisSupported: true })
  }

  const libraryConfig = {
    isKnownTestsEnabled: true,
    isEarlyFlakeDetectionEnabled: true,
    earlyFlakeDetectionFaultyThreshold: 100,
    isTestManagementEnabled: true,
    isImpactedTestsEnabled: true,
  }

  it('disables everything without a configuration', async () => {
    respond('library-configuration', { err: new Error('no settings'), repositoryRoot })

    assertObjectContains(await fetch(), {
      isEarlyFlakeDetectionEnabled: false,
      isFlakyTestRetriesEnabled: false,
      isSuitesSkippingEnabled: false,
      isTestManagementEnabled: false,
    })
  })

  it('only gives a suite what belongs to it', async () => {
    const properties = { quarantined: true }
    respond('library-configuration', { libraryConfig, repositoryRoot })
    respond('known-tests', { knownTests: { 'node-test': { [testSuite]: ['known'], 'other.js': ['other'] } } })
    respond('test-management-tests', {
      testManagementTests: {
        'node-test': { suites: { [testSuite]: { tests: { managed: { properties } } }, 'other.js': { tests: {} } } },
      },
    })
    respond('modified-files', { modifiedFiles: { 'other.js': [1] } })

    assertObjectContains(getSuiteConfiguration(await fetch(), __filename), {
      testSuite,
      isEarlyFlakeDetectionEnabled: true,
      knownTests: ['known'],
      managedTests: { managed: { properties } },
      isModified: false,
    })
  })

  it('does not detect new tests when known tests fail', async () => {
    respond('library-configuration', { libraryConfig, repositoryRoot })
    respond('known-tests', { err: new Error('no known tests') })
    const configuration = await fetch()

    assert.equal(configuration.isEarlyFlakeDetectionEnabled, false)
    assert.equal(configuration.isEarlyFlakeDetectionFaulty, false)
    assert.equal(getSuiteConfiguration(configuration, __filename).knownTests, undefined)
  })

  for (const knownTests of [
    undefined,
    {},
    { mocha: { 'other.js': ['other'] } },
    { 'node-test': {} },
    { 'node-test': { 'other.js': [] } },
  ]) {
    it(`does not detect new tests when the known tests are ${JSON.stringify(knownTests)}`, async () => {
      respond('library-configuration', { libraryConfig, repositoryRoot })
      respond('known-tests', { knownTests })
      const configuration = await fetch()

      assert.equal(configuration.isEarlyFlakeDetectionEnabled, false)
      assert.equal(configuration.isEarlyFlakeDetectionFaulty, false)
      assert.equal(getSuiteConfiguration(configuration, __filename).knownTests, undefined)
    })
  }

  it('disables test management when its request fails', async () => {
    respond('library-configuration', { libraryConfig, repositoryRoot })
    respond('test-management-tests', { err: new Error('no tests') })

    assert.equal((await fetch()).isTestManagementEnabled, false)
  })
})
