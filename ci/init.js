'use strict'

/* eslint-disable no-console */
const exporters = require('../ext/exporters')
const { getEnvironmentVariable, getValueFromEnvSources } = require('../packages/dd-trace/src/config/helper')
const { isTrue } = require('../packages/dd-trace/src/util')

const PACKAGE_MANAGER_REGEX = /bin[/\\](?:npm|yarn|pnpm)/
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
  return Boolean(process.argv[1] && PACKAGE_MANAGER_REGEX.test(process.argv[1]))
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
  if (getValueFromEnvSources('DD_TRACE_DEBUG') || getValueFromEnvSources('DD_TRACE_LOG_LEVEL', true) === 'debug') {
    require('../packages/dd-trace/src/log').debug('dd-trace is not initialized in a package manager.')
  }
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
const shouldInitializeTracer = shouldInit && !skipVitestWorkerInit
const tracer = shouldInitializeTracer
  ? require('../packages/dd-trace')
  : createLazyNoopTracer()

if (shouldInitializeTracer) {
  tracer.use('fs', false)
  tracer.use('child_process', false)
  tracer.init(baseOptions)
}

module.exports = tracer

function createLazyNoopTracer () {
  let noopTracer
  const getNoopTracer = () => {
    if (!noopTracer) {
      const NoopProxy = require('../packages/dd-trace/src/noop/proxy')
      noopTracer = new NoopProxy()
      noopTracer.tracer = proxy
      noopTracer.default = proxy
    }
    return noopTracer
  }

  const proxy = new Proxy({}, {
    get (_target, prop, receiver) {
      if (prop === 'then') return
      return Reflect.get(getNoopTracer(), prop, receiver)
    },
    set (_target, prop, value) {
      return Reflect.set(getNoopTracer(), prop, value)
    },
    has (_target, prop) {
      return Reflect.has(getNoopTracer(), prop)
    },
    ownKeys () {
      return Reflect.ownKeys(getNoopTracer())
    },
    getOwnPropertyDescriptor (_target, prop) {
      return Reflect.getOwnPropertyDescriptor(getNoopTracer(), prop)
    },
    defineProperty (_target, prop, descriptor) {
      return Reflect.defineProperty(getNoopTracer(), prop, descriptor)
    },
    deleteProperty (_target, prop) {
      return Reflect.deleteProperty(getNoopTracer(), prop)
    },
    getPrototypeOf () {
      return Reflect.getPrototypeOf(getNoopTracer())
    },
  })

  return proxy
}

function shouldSkipVitestWorkerInit () {
  return getValueFromEnvSources('DD_VITEST_WORKER') &&
    isVitestNoWorkerInitActive()
}

function isVitestNoWorkerInitActive () {
  // eslint-disable-next-line eslint-rules/eslint-process-env
  return isTrue(process.env[VITEST_NO_WORKER_INIT_ACTIVE_ENV])
}
