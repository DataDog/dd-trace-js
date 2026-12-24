'use strict'

/* eslint-disable no-console */
const exporters = require('../ext/exporters')
const { NODE_TEST_WORKER_ENV } = require('../packages/dd-trace/src/ci-visibility/exporters/test-worker/node-test')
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
  'node-test': exporters.NODE_TEST_WORKER,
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
  if (getEnvironmentVariable(NODE_TEST_WORKER_ENV)) return 'node-test'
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

  // node:test is part of Node.js and `node --test` never loads its public module, so there is no module load to
  // activate the instrumentation from.
  if (testWorkerType === null || testWorkerType === 'node-test') {
    require('../packages/datadog-instrumentations/src/node-test').activate()
  }
}

module.exports = tracer

function createLazyNoopTracer () {
  let initialized = false
  const target = {}
  const ensureInitialized = () => {
    if (!initialized) {
      const NoopProxy = require('../packages/dd-trace/src/noop/proxy')
      const noopTracer = new NoopProxy()
      Object.setPrototypeOf(target, Object.getPrototypeOf(noopTracer))
      Object.defineProperties(target, Object.getOwnPropertyDescriptors(noopTracer))
      target.tracer = proxy
      target.default = proxy
      initialized = true
    }
    return target
  }

  const proxy = new Proxy(target, {
    get (_target, prop, receiver) {
      if (prop === 'then' && !initialized) return
      return Reflect.get(ensureInitialized(), prop, receiver)
    },
    set (_target, prop, value) {
      return Reflect.set(ensureInitialized(), prop, value)
    },
    has (_target, prop) {
      return Reflect.has(ensureInitialized(), prop)
    },
    ownKeys () {
      return Reflect.ownKeys(ensureInitialized())
    },
    getOwnPropertyDescriptor (_target, prop) {
      return Reflect.getOwnPropertyDescriptor(ensureInitialized(), prop)
    },
    defineProperty (_target, prop, descriptor) {
      return Reflect.defineProperty(ensureInitialized(), prop, descriptor)
    },
    deleteProperty (_target, prop) {
      return Reflect.deleteProperty(ensureInitialized(), prop)
    },
    getPrototypeOf () {
      return Reflect.getPrototypeOf(ensureInitialized())
    },
    setPrototypeOf (_target, proto) {
      return Reflect.setPrototypeOf(ensureInitialized(), proto)
    },
    isExtensible () {
      return Reflect.isExtensible(ensureInitialized())
    },
    preventExtensions () {
      return Reflect.preventExtensions(ensureInitialized())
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
