'use strict'

const fs = require('node:fs')

const { getChannelPromise } = require('../helpers/channel')
const { channel } = require('../helpers/instrument')
const { EMPTY_EFD_RETRY_POLICY } = require('../../../dd-trace/src/ci-visibility/efd-retry-policy')
const log = require('../../../dd-trace/src/log')
const {
  getIsFaultyEarlyFlakeDetection,
  getTestOptimizationRequestResults,
  getTestSuitePath,
  isModifiedTest,
} = require('../../../dd-trace/src/plugins/util/test')

const FRAMEWORK = 'node-test'

const libraryConfigurationCh = channel('ci:node-test:library-configuration')
const knownTestsCh = channel('ci:node-test:known-tests')
const skippableSuitesCh = channel('ci:node-test:test-suite:skippable')
const testManagementTestsCh = channel('ci:node-test:test-management-tests')
const modifiedFilesCh = channel('ci:node-test:modified-files')

/**
 * @typedef {{ quarantined?: boolean, disabled?: boolean, attempt_to_fix?: boolean }} TestManagementProperties
 *
 * @typedef {object} SessionConfiguration
 * @property {string} repositoryRoot
 * @property {Array<{ pattern: string, owners: string[] }>|null|undefined} codeOwnersEntries
 * @property {boolean} isCodeCoverageEnabled
 * @property {boolean} isSuitesSkippingEnabled
 * @property {Set<string>} skippableSuites
 * @property {string|undefined} itrCorrelationId
 * @property {boolean} isEarlyFlakeDetectionEnabled
 * @property {boolean} isEarlyFlakeDetectionFaulty
 * @property {import('../../../dd-trace/src/ci-visibility/efd-retry-policy').EfdRetryPolicy}
 *   earlyFlakeDetectionRetryPolicy
 * @property {Record<string, string[]>|undefined} knownTests
 * @property {boolean} isFlakyTestRetriesEnabled
 * @property {number} flakyTestRetriesCount
 * @property {boolean} isDynamicAtrEnabled
 * @property {number[]|null} dynamicAtrBuckets
 * @property {boolean} isDiEnabled
 * @property {boolean} isTestManagementEnabled
 * @property {number} testManagementAttemptToFixRetries
 * @property {Record<string, { tests?: Record<string, { properties?: TestManagementProperties }> }>|undefined}
 *   managedSuites
 * @property {Record<string, number[]>|undefined} modifiedFiles
 *
 * @typedef {object} SuiteConfiguration
 * @property {string} testSuite
 * @property {string} testSuiteAbsolutePath
 * @property {string} repositoryRoot
 * @property {Array<{ pattern: string, owners: string[] }>|null|undefined} [codeOwnersEntries]
 * @property {boolean} [isCodeCoverageEnabled]
 * @property {boolean} [isEarlyFlakeDetectionEnabled]
 * @property {import('../../../dd-trace/src/ci-visibility/efd-retry-policy').EfdRetryPolicy}
 *   [earlyFlakeDetectionRetryPolicy]
 * @property {string[]} [knownTests] Known tests in the suite. Missing when new tests can not be detected.
 * @property {boolean} [isFlakyTestRetriesEnabled]
 * @property {number} [flakyTestRetriesCount]
 * @property {boolean} [isDynamicAtrEnabled]
 * @property {number[]|null} [dynamicAtrBuckets]
 * @property {boolean} [isDiEnabled]
 * @property {number} [testManagementAttemptToFixRetries]
 * @property {Record<string, { properties?: TestManagementProperties }>} [managedTests]
 * @property {boolean} [isModified]
 */

/**
 * Git reports the repository root without symbolic links, while Node.js keeps the paths the user gave it.
 *
 * @param {string} filename
 */
function realpath (filename) {
  try {
    return fs.realpathSync(filename)
  } catch {
    return filename
  }
}

/**
 * @param {string} [repositoryRoot]
 * @returns {SessionConfiguration}
 */
function getDefaultConfiguration (repositoryRoot = process.cwd()) {
  return {
    repositoryRoot: realpath(repositoryRoot),
    codeOwnersEntries: undefined,
    isCodeCoverageEnabled: false,
    isSuitesSkippingEnabled: false,
    skippableSuites: new Set(),
    itrCorrelationId: undefined,
    isEarlyFlakeDetectionEnabled: false,
    isEarlyFlakeDetectionFaulty: false,
    earlyFlakeDetectionRetryPolicy: EMPTY_EFD_RETRY_POLICY,
    knownTests: undefined,
    isFlakyTestRetriesEnabled: false,
    flakyTestRetriesCount: 0,
    isDynamicAtrEnabled: false,
    dynamicAtrBuckets: null,
    isDiEnabled: false,
    isTestManagementEnabled: false,
    testManagementAttemptToFixRetries: 0,
    managedSuites: undefined,
    modifiedFiles: undefined,
  }
}

/**
 * Applies the known tests response. New tests can only be told apart when the response is usable.
 *
 * @param {SessionConfiguration} configuration
 * @param {{ err?: Error, knownTests?: Record<string, Record<string, string[]>> }|undefined} response
 * @param {number} faultyThreshold
 * @param {string[]} suiteFiles
 */
function applyKnownTests (configuration, response, faultyThreshold, suiteFiles) {
  if (!response || response.err) {
    configuration.isEarlyFlakeDetectionEnabled = false
    return
  }

  const knownTests = response.knownTests?.[FRAMEWORK]
  // Without anything to compare to, every test would look new. That says nothing about how many of them are.
  if (!knownTests || !Object.values(knownTests).some(testNames => testNames?.length > 0)) {
    configuration.isEarlyFlakeDetectionEnabled = false
    return
  }

  const suites = suiteFiles.map(file => getTestSuitePath(realpath(file), configuration.repositoryRoot))
  if (getIsFaultyEarlyFlakeDetection(suites, knownTests, faultyThreshold)) {
    configuration.isEarlyFlakeDetectionEnabled = false
    configuration.isEarlyFlakeDetectionFaulty = true
    log.warn('New test detection is disabled because the number of new tests is too high.')
    return
  }

  configuration.knownTests = knownTests
}

/**
 * Fetches everything the session needs to know before its first test runs.
 *
 * @param {object} options
 * @param {string} options.frameworkVersion
 * @param {string[]} options.suiteFiles Absolute paths of every test file in the session.
 * @param {boolean} options.isTestImpactAnalysisSupported
 * @returns {Promise<SessionConfiguration>}
 */
async function fetchConfiguration ({ frameworkVersion, suiteFiles, isTestImpactAnalysisSupported }) {
  const { err, libraryConfig, repositoryRoot, codeOwnersEntries } =
    await getChannelPromise(libraryConfigurationCh, {
      frameworkVersion,
      disableTestImpactAnalysis: !isTestImpactAnalysisSupported,
    }) ?? {}

  const configuration = getDefaultConfiguration(repositoryRoot)
  configuration.codeOwnersEntries = codeOwnersEntries
  if (err || !libraryConfig) return configuration

  const { isItrEnabled, isKnownTestsEnabled, isImpactedTestsEnabled } = libraryConfig
  configuration.isCodeCoverageEnabled = Boolean(isItrEnabled && libraryConfig.isCodeCoverageEnabled)
  configuration.isSuitesSkippingEnabled = Boolean(isItrEnabled && libraryConfig.isSuitesSkippingEnabled)
  configuration.isEarlyFlakeDetectionEnabled = Boolean(libraryConfig.isEarlyFlakeDetectionEnabled)
  configuration.earlyFlakeDetectionRetryPolicy =
    libraryConfig.earlyFlakeDetectionRetryPolicy ?? EMPTY_EFD_RETRY_POLICY
  configuration.isFlakyTestRetriesEnabled = Boolean(libraryConfig.isFlakyTestRetriesEnabled)
  configuration.flakyTestRetriesCount = libraryConfig.flakyTestRetriesCount ?? 0
  configuration.isDynamicAtrEnabled = Boolean(libraryConfig.isDynamicAtrEnabled)
  configuration.dynamicAtrBuckets = libraryConfig.dynamicAtrBuckets ?? null
  configuration.isDiEnabled = Boolean(libraryConfig.isDiEnabled)
  configuration.isTestManagementEnabled = Boolean(libraryConfig.isTestManagementEnabled)
  configuration.testManagementAttemptToFixRetries = libraryConfig.testManagementAttemptToFixRetries ?? 0

  const {
    knownTestsResponse,
    skippableSuitesResponse,
    testManagementTestsResponse,
    modifiedFilesResponse,
  } = await getTestOptimizationRequestResults({
    isKnownTestsEnabled,
    isSuitesSkippingEnabled: configuration.isSuitesSkippingEnabled,
    isTestManagementTestsEnabled: configuration.isTestManagementEnabled,
    isImpactedTestsEnabled,
    getKnownTests: () => getChannelPromise(knownTestsCh),
    getSkippableSuites: () => getChannelPromise(skippableSuitesCh),
    getTestManagementTests: () => getChannelPromise(testManagementTestsCh),
    getModifiedFiles: () => getChannelPromise(modifiedFilesCh),
  })

  if (isKnownTestsEnabled) {
    applyKnownTests(
      configuration,
      knownTestsResponse,
      libraryConfig.earlyFlakeDetectionFaultyThreshold ?? 0,
      suiteFiles
    )
  } else {
    configuration.isEarlyFlakeDetectionEnabled = false
  }

  if (skippableSuitesResponse && !skippableSuitesResponse.err) {
    configuration.skippableSuites = new Set(skippableSuitesResponse.skippableSuites)
    configuration.itrCorrelationId = skippableSuitesResponse.itrCorrelationId
  }

  if (configuration.isTestManagementEnabled) {
    if (!testManagementTestsResponse || testManagementTestsResponse.err) {
      configuration.isTestManagementEnabled = false
    } else {
      configuration.managedSuites = testManagementTestsResponse.testManagementTests?.[FRAMEWORK]?.suites
    }
  }

  if (modifiedFilesResponse && !modifiedFilesResponse.err) {
    configuration.modifiedFiles = modifiedFilesResponse.modifiedFiles
  }

  return configuration
}

/**
 * Narrows the session configuration to one suite, so that workers only receive what they use.
 *
 * @param {SessionConfiguration} configuration
 * @param {string} filename
 * @returns {SuiteConfiguration}
 */
function getSuiteConfiguration (configuration, filename) {
  const { repositoryRoot, knownTests, managedSuites, modifiedFiles } = configuration
  const testSuiteAbsolutePath = realpath(filename)
  const testSuite = getTestSuitePath(testSuiteAbsolutePath, repositoryRoot)

  return {
    testSuite,
    testSuiteAbsolutePath,
    repositoryRoot,
    codeOwnersEntries: configuration.codeOwnersEntries,
    isCodeCoverageEnabled: configuration.isCodeCoverageEnabled,
    isEarlyFlakeDetectionEnabled: configuration.isEarlyFlakeDetectionEnabled,
    earlyFlakeDetectionRetryPolicy: configuration.earlyFlakeDetectionRetryPolicy,
    knownTests: knownTests && (knownTests[testSuite] ?? []),
    isFlakyTestRetriesEnabled: configuration.isFlakyTestRetriesEnabled,
    flakyTestRetriesCount: configuration.flakyTestRetriesCount,
    isDynamicAtrEnabled: configuration.isDynamicAtrEnabled,
    dynamicAtrBuckets: configuration.dynamicAtrBuckets,
    isDiEnabled: configuration.isDiEnabled,
    testManagementAttemptToFixRetries: configuration.testManagementAttemptToFixRetries,
    managedTests: managedSuites?.[testSuite]?.tests,
    isModified: isModifiedTest(testSuite, null, null, modifiedFiles, FRAMEWORK),
  }
}

/**
 * @param {SuiteConfiguration} configuration
 * @param {string} testName
 */
function isNewTest ({ knownTests }, testName) {
  return knownTests !== undefined && !knownTests.includes(testName)
}

/**
 * Test Management does not apply to new tests, so whatever the backend assigned to them is ignored.
 *
 * @param {SuiteConfiguration} configuration
 * @param {string} testName
 * @param {boolean} [isNew]
 * @returns {TestManagementProperties}
 */
function getManagedProperties (configuration, testName, isNew = isNewTest(configuration, testName)) {
  return (!isNew && configuration.managedTests?.[testName]?.properties) || {}
}

/**
 * @param {SuiteConfiguration} configuration
 */
function hasAttemptToFix (configuration) {
  return Object.keys(configuration.managedTests ?? {}).some(testName => {
    return getManagedProperties(configuration, testName).attempt_to_fix
  })
}

module.exports = {
  fetchConfiguration,
  getDefaultConfiguration,
  getManagedProperties,
  getSuiteConfiguration,
  hasAttemptToFix,
  isNewTest,
  realpath,
}
