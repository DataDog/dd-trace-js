'use strict'

/* eslint-disable no-console */

// Jest 27.5–28.x (jest-runtime) synchronously spawns a throwaway `node --eval` probe on module
// load in both the main process and every worker to detect `node:` ESM prefix support. Skip
// loading dd-trace in that probe so NODE_OPTIONS=-r dd-trace/ci/init does not pay full tracer
// startup on every Jest process and worker.
const JEST_NODE_PREFIX_PROBE =
  'import("node:fs").then(() => console.log(true), () => console.log(false));'

function isJestNodePrefixProbe () {
  if (process.argv.length !== 1) return false

  for (let i = 0; i < process.execArgv.length; i++) {
    if (process.execArgv[i] === '--eval' && process.execArgv[i + 1] === JEST_NODE_PREFIX_PROBE) {
      return true
    }
  }

  return false
}

if (isJestNodePrefixProbe()) {
  module.exports = {
    init () {},
    use () {},
  }
  return
}

const exporters = require('../ext/exporters')
const log = require('../packages/dd-trace/src/log')
const { getEnvironmentVariable, getValueFromEnvSources } = require('../packages/dd-trace/src/config/helper')
const { isTrue } = require('../packages/dd-trace/src/util')

const PACKAGE_MANAGERS = ['npm', 'yarn', 'pnpm']
const DEFAULT_FLUSH_INTERVAL = 10_000
const JEST_FLUSH_INTERVAL = 0
const VITEST_NO_WORKER_INIT_ACTIVE_ENV = 'DD_TEST_OPT_VITEST_NO_WORKER_INIT_ACTIVE'
const EXPORTER_MAP = {
  jest: exporters.JEST_WORKER,
  cucumber: exporters.CUCUMBER_WORKER,
  mocha: exporters.MOCHA_WORKER,
  playwright: exporters.PLAYWRIGHT_WORKER,
  vitest: exporters.VITEST_WORKER,
}

function isPackageManager () {
  return PACKAGE_MANAGERS.some(packageManager =>
    process.argv[1]?.includes(`bin/${packageManager}`)
  )
}

function detectTestWorkerType () {
  if (getEnvironmentVariable('JEST_WORKER_ID')) return 'jest'
  if (getEnvironmentVariable('CUCUMBER_WORKER_ID')) return 'cucumber'
  if (getEnvironmentVariable('MOCHA_WORKER_ID')) return 'mocha'
  if (getValueFromEnvSources('DD_PLAYWRIGHT_WORKER')) return 'playwright'
  if (getEnvironmentVariable('TINYPOOL_WORKER_ID') || getValueFromEnvSources('DD_VITEST_WORKER')) return 'vitest'
  return null
}

const testWorkerType = detectTestWorkerType()
const isTestWorker = testWorkerType !== null
const isJestWorker = testWorkerType === 'jest'

const baseOptions = {
  startupLogs: false,
  isCiVisibility: true,
  flushInterval: isJestWorker ? JEST_FLUSH_INTERVAL : DEFAULT_FLUSH_INTERVAL,
}

// skipDefault: CI visibility stays on unless DD_CIVISIBILITY_ENABLED is explicitly false; the
// registered default (false) would otherwise turn it off whenever the variable is unset.
let shouldInit = getValueFromEnvSources('DD_CIVISIBILITY_ENABLED', true) !== false
const isGlobalAgentlessEnabled = getValueFromEnvSources('DD_AGENTLESS_ENABLED')
const isAgentlessEnabled = isGlobalAgentlessEnabled ||
  getValueFromEnvSources('DD_CIVISIBILITY_AGENTLESS_ENABLED')

if (!isTestWorker && isPackageManager()) {
  log.debug('dd-trace is not initialized in a package manager.')
  shouldInit = false
}

if (isTestWorker) {
  baseOptions.experimental = {
    exporter: EXPORTER_MAP[testWorkerType],
  }
} else {
  if (isAgentlessEnabled) {
    if (getValueFromEnvSources('DD_API_KEY')) {
      baseOptions.experimental = {
        exporter: 'datadog',
      }
    } else {
      const configurationName = isGlobalAgentlessEnabled
        ? 'DD_AGENTLESS_ENABLED'
        : 'DD_CIVISIBILITY_AGENTLESS_ENABLED'
      console.error(
        `${configurationName} is set, but neither ` +
        'DD_API_KEY nor DATADOG_API_KEY are set in your environment, so ' +
        'dd-trace will not be initialized.'
      )
      shouldInit = false
    }
  } else {
    baseOptions.experimental = {
      exporter: 'agent_proxy',
    }
  }
}

const skipVitestWorkerInit = shouldSkipVitestWorkerInit()
const tracer = skipVitestWorkerInit
  ? {
      init () {},
      use () {},
    }
  : require('../packages/dd-trace')

if (shouldInit && !skipVitestWorkerInit) {
  tracer.init(baseOptions)
  tracer.use('fs', false)
  tracer.use('child_process', false)
}

module.exports = tracer

function shouldSkipVitestWorkerInit () {
  return getValueFromEnvSources('DD_VITEST_WORKER') &&
    isVitestNoWorkerInitActive()
}

function isVitestNoWorkerInitActive () {
  // eslint-disable-next-line eslint-rules/eslint-process-env
  return isTrue(process.env[VITEST_NO_WORKER_INIT_ACTIVE_ENV])
}
