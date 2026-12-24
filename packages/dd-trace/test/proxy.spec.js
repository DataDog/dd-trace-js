'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { once } = require('node:events')
const http = require('node:http')
const path = require('node:path')
const { inspect } = require('node:util')

const { describe, it, beforeEach, afterEach } = require('mocha')
const dc = require('dc-polyfill')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

const { storage } = require('../../datadog-core')
const { cpuProfilingAvailable } = require('../src/profiling/runtime-capabilities')
const RemoteConfigCapabilities = require('../src/remote_config/capabilities')

require('./setup/core')

const legacyStorage = storage('legacy')

describe('TracerProxy', () => {
  let ProxyClass
  let proxy
  let DatadogTracer
  let NoopTracer
  let AIGuardSdk
  let NoopAIGuardSdk
  let AppsecSdk
  let NoopAppsecSdk
  let tracer
  let NoopProxy
  let noop
  let aiguardSdk
  let noopAiguardSdk
  let appsecSdk
  let noopAppsecSdk
  let Config
  let config
  let runtimeMetrics
  let dynamicInstrumentation
  let log
  let profiler
  let appsec
  let aiguard
  let telemetry
  let iast
  let rewriter
  let openfeature
  let PluginManager
  let pluginManager
  let flare
  let RemoteConfig
  let handlers
  let rc
  let dogStatsD
  let noopDogStatsDClient
  let NoopDogStatsDClient
  let OpenFeatureProvider
  let openfeatureProvider
  let registerTelemetryFlusher
  let initializeServerlessTelemetry
  let supportsServerlessTelemetryRetention
  let flushServerlessTelemetry
  let otelThreadCtx

  beforeEach(() => {
    process.env.DD_TRACE_MOCHA_ENABLED = 'false'

    aiguardSdk = {
      evaluate: sinon.stub(),
    }

    appsecSdk = {
      trackUserLoginSuccessEvent: sinon.stub(),
      trackUserLoginFailureEvent: sinon.stub(),
      trackCustomEvent: sinon.stub(),
    }

    pluginManager = {
      configure: sinon.spy(),
    }

    tracer = {
      getStartupConfig: sinon.stub(),
      use: sinon.stub().returns('tracer'),
      trace: sinon.stub().returns('test'),
      wrap: sinon.stub().returns('fn'),
      startSpan: sinon.stub().returns('span'),
      inject: sinon.stub().returns('tracer'),
      extract: sinon.stub().returns('spanContext'),
      setUrl: sinon.stub(),
      configure: sinon.spy(),
    }

    noop = {
      use: sinon.stub().returns('tracer'),
      trace: sinon.stub().returns('test'),
      wrap: sinon.stub().returns('fn'),
      startSpan: sinon.stub().returns('span'),
      inject: sinon.stub().returns('noop'),
      extract: sinon.stub().returns('spanContext'),
      setUrl: sinon.stub(),
      configure: sinon.spy(),
    }

    noopAiguardSdk = {
      evaluate: sinon.stub(),
    }

    noopAppsecSdk = {
      trackUserLoginSuccessEvent: sinon.stub(),
      trackUserLoginFailureEvent: sinon.stub(),
      trackCustomEvent: sinon.stub(),
    }

    noopDogStatsDClient = {
      increment: sinon.spy(),
      decrement: sinon.spy(),
      gauge: sinon.spy(),
      distribution: sinon.spy(),
      histogram: sinon.spy(),
      flush: sinon.spy(),
    }

    {
      const dogstatsdIncrements = []
      let dogstatsdConfig
      let dogstatsdFlushes = 0

      class FauxDogStatsDClient {
        constructor (cfg) {
          dogstatsdConfig = cfg
        }

        increment () {
          dogstatsdIncrements.push(arguments)
        }

        flush () {
          dogstatsdFlushes++
        }
      }

      dogStatsD = {
        CustomMetrics: FauxDogStatsDClient,
        _increments: () => dogstatsdIncrements,
        _config: () => dogstatsdConfig,
        _flushes: () => dogstatsdFlushes,
      }
    }

    log = {
      error: sinon.spy(),
      warn: sinon.spy(),
    }

    DatadogTracer = sinon.stub().returns(tracer)
    NoopTracer = sinon.stub().returns(noop)
    AIGuardSdk = sinon.stub().returns(aiguardSdk)
    NoopAIGuardSdk = sinon.stub().returns(noopAiguardSdk)
    AppsecSdk = sinon.stub().returns(appsecSdk)
    NoopAppsecSdk = sinon.stub().returns(noopAppsecSdk)
    PluginManager = sinon.stub().returns(pluginManager)
    NoopDogStatsDClient = sinon.stub().returns(noopDogStatsDClient)

    config = {
      DD_API_KEY: 'api-key',
      DD_APP_KEY: 'app-key',
      DD_TRACE_ENABLED: true,
      agent: {},
      testOptimization: {},
      dataStreams: {},
      dbm: {},
      featureFlags: {
        DD_EXPERIMENTAL_FLAGGING_PROVIDER_ENABLED: false,
        DD_EXPERIMENTAL_FLAGGING_PROVIDER_INITIALIZATION_TIMEOUT_MS: 30_000,
        DD_EXPERIMENTAL_FLAGGING_PROVIDER_SPAN_ENRICHMENT_ENABLED: false,
        DD_FEATURE_FLAGS_CONFIGURATION_SOURCE: 'agentless',
        DD_FEATURE_FLAGS_ENABLED: false,
      },
      experimental: {
        flaggingProvider: {},
      },
      aiguard: {
        DD_AI_GUARD_ENABLED: true,
      },
      DD_INJECTION_ENABLED: undefined,
      logger: 'logger',
      logging: {},
      profiling: {},
      tracing: {
        DD_APM_TRACING_ENABLED: false,
      },
      appsec: {},
      iast: {},
      DD_CRASHTRACKING_ENABLED: false,
      dynamicInstrumentation: {},
      remoteConfig: {
        DD_REMOTE_CONFIGURATION_ENABLED: true,
      },
      runtimeMetrics: {
        DD_RUNTIME_METRICS_ENABLED: false,
      },
      resource: {
        DD_TAGS: {},
      },
      websocket: {},
      setRemoteConfig: sinon.stub(),
      llmobs: {},
    }
    Config = sinon.stub().returns(config)

    runtimeMetrics = {
      start: sinon.spy(),
      flush: sinon.spy(),
    }

    dynamicInstrumentation = {
      configure: sinon.spy(),
      isStarted: sinon.stub().returns(false),
      start: sinon.spy(),
      stop: sinon.spy(),
    }

    registerTelemetryFlusher = sinon.stub().returns(() => {})
    initializeServerlessTelemetry = sinon.spy()
    supportsServerlessTelemetryRetention = sinon.stub().returns(true)
    flushServerlessTelemetry = sinon.spy()

    profiler = {
      isStarted: sinon.stub().returns(true),
      getRunningProfileTypes: sinon.stub().returns([]),
      start: sinon.stub().returns(true),
      stop: sinon.spy(),
      setCustomLabelKeys: sinon.spy(),
      runWithLabels: sinon.stub().callsFake((labels, fn) => fn()),
    }

    appsec = {
      enable: sinon.spy(),
      disable: sinon.spy(),
    }

    aiguard = {
      enable: sinon.spy(),
      disable: sinon.spy(),
    }

    telemetry = {
      start: sinon.spy(),
    }

    iast = {
      enable: sinon.spy(),
      disable: sinon.spy(),
    }

    rewriter = {
      enable: sinon.spy(),
      disable: sinon.spy(),
    }

    openfeature = {
      enable: sinon.spy(),
      disable: sinon.spy(),
    }

    OpenFeatureProvider = sinon.stub().callsFake(function () {
      openfeatureProvider = {
        setConfiguration: sinon.spy(),
      }
      return openfeatureProvider
    })

    flare = {
      enable: sinon.spy(),
      disable: sinon.spy(),
      prepare: sinon.spy(),
      send: sinon.spy(),
      cleanup: sinon.spy(),
    }

    otelThreadCtx = {
      start: sinon.stub().returns(true),
    }

    handlers = new Map()
    rc = {
      setProductHandler (product, handler) { handlers.set(product, handler) },
      removeProductHandler (product) { handlers.delete(product) },
      updateCapabilities: sinon.spy(),
      setBatchHandler (products, handler) {
        for (const product of products) {
          handlers.set(product, handler)
        }
      },
      removeBatchHandler: sinon.spy(),
      subscribeProducts: sinon.spy(),
      unsubscribeProducts: sinon.spy(),
    }

    RemoteConfig = sinon.stub().returns(rc)

    NoopProxy = proxyquire('../src/noop/proxy', {
      './tracer': NoopTracer,
      '../aiguard/noop': NoopAIGuardSdk,
      '../appsec/sdk/noop': NoopAppsecSdk,
      './dogstatsd': NoopDogStatsDClient,
    })

    ProxyClass = proxyquire('../src/proxy', {
      './tracer': DatadogTracer,
      './noop/proxy': NoopProxy,
      './config': Config,
      './plugin_manager': PluginManager,
      './runtime_metrics': runtimeMetrics,
      './startup-log': {
        setStartupLogConfig: sinon.spy(),
        setStartupLogPluginManager: sinon.spy(),
        startupLog: sinon.spy(),
      },
      './debugger': dynamicInstrumentation,
      './log': log,
      './profiler': profiler,
      './appsec': appsec,
      './appsec/iast': iast,
      './appsec/iast/taint-tracking/rewriter': rewriter,
      './aiguard': aiguard,
      './telemetry': telemetry,
      './remote_config': RemoteConfig,
      './aiguard/sdk': AIGuardSdk,
      './appsec/sdk': AppsecSdk,
      './dogstatsd': dogStatsD,
      './noop/dogstatsd': NoopDogStatsDClient,
      './flare': flare,
      './openfeature': openfeature,
      './openfeature/flagging_provider': OpenFeatureProvider,
      './otel-thread-ctx': otelThreadCtx,
      './serverless': {
        IS_SERVERLESS: false,
        initializeServerlessTelemetry,
        supportsServerlessTelemetryRetention,
      },
      './flush': { flushServerlessTelemetry, registerTelemetryFlusher },
    })

    proxy = new ProxyClass()
  })

  describe('uninitialized', () => {
    it('does not load inactive feature modules when required', () => {
      const entry = require.resolve('..')
      const optionalModules = [
        require.resolve('../src/debugger'),
        require.resolve('../src/llmobs/experiments/noop'),
      ]
      const script = `
        const optionalModules = ${JSON.stringify(optionalModules)}
        require(${JSON.stringify(entry)})
        process.stdout.write(JSON.stringify(optionalModules.map(path => require.cache[path] !== undefined)))
      `
      const result = spawnSync(process.execPath, ['--eval', script], { encoding: 'utf8', timeout: 5_000 })

      assert.strictEqual(result.status, 0, result.stderr)
      assert.deepStrictEqual(JSON.parse(result.stdout), [false, false])
    })

    describe('init', () => {
      it('should return itself', () => {
        assert.strictEqual(proxy.init(), proxy)
      })

      it('should initialize and configure an instance of DatadogTracer', () => {
        const options = {}

        proxy.init(options)

        sinon.assert.calledWith(Config, options)
        sinon.assert.calledWith(DatadogTracer, config)
        sinon.assert.calledOnceWithExactly(RemoteConfig, config)
        sinon.assert.notCalled(rewriter.enable)
      })

      it('initializes AI Guard with all required configuration', () => {
        proxy.init()

        sinon.assert.calledOnceWithExactly(AIGuardSdk, tracer, config)
        sinon.assert.calledOnceWithExactly(aiguard.enable, tracer, config)
        sinon.assert.notCalled(log.error)
      })

      for (const missing of [
        ['DD_API_KEY'],
        ['DD_APP_KEY'],
        ['DD_API_KEY', 'DD_APP_KEY'],
      ]) {
        it(`does not initialize AI Guard without ${missing.join(' or ')}`, () => {
          for (const name of missing) {
            config[name] = undefined
          }
          config.tracing.DD_APM_TRACING_ENABLED = true

          proxy.init()

          sinon.assert.calledOnceWithExactly(DatadogTracer, config, undefined)
          sinon.assert.notCalled(AIGuardSdk)
          sinon.assert.notCalled(aiguard.enable)
          sinon.assert.calledOnceWithExactly(
            log.error,
            'AIGuard: missing api and/or app keys, use env DD_API_KEY and DD_APP_KEY'
          )

          const messages = [{ role: 'user', content: 'What day is today?' }]
          proxy.aiguard.evaluate(messages)
          sinon.assert.calledOnceWithExactly(noopAiguardSdk.evaluate, messages)
        })
      }

      it('does not validate required AI Guard configuration while AI Guard is disabled', () => {
        config.DD_API_KEY = undefined
        config.DD_APP_KEY = undefined
        config.aiguard.DD_AI_GUARD_ENABLED = false

        proxy.init()

        sinon.assert.notCalled(AIGuardSdk)
        sinon.assert.notCalled(aiguard.enable)
        sinon.assert.notCalled(log.error)
      })

      it('only loads Test Optimization startup modules through ci/init', () => {
        const repoRoot = path.resolve(__dirname, '../../..')
        const testOptimizationRoot = path.join(repoRoot, 'packages/dd-trace/src/ci-visibility') + path.sep
        const logSubmissionModule = require.resolve('../src/log-submission/log-submission-plugin')
        const modules = [
          require.resolve('../src/ci-visibility/test-api-manual/test-api-manual-plugin'),
          require.resolve('../src/ci-visibility/dynamic-instrumentation'),
        ]
        const script = `
          const tracer = require(process.env.DD_TRACE_TEST_ENTRYPOINT)
          if (process.env.DD_TRACE_TEST_CALL_INIT === 'true') {
            tracer.init()
          }
          const modules = ${JSON.stringify(modules)}
          const loaded = modules.map(module => require.cache[module] !== undefined)
          const logSubmissionLoaded = require.cache[${JSON.stringify(logSubmissionModule)}] !== undefined
          const testOptimizationModuleCount = Object.keys(require.cache)
            .filter(module => module.startsWith(${JSON.stringify(testOptimizationRoot)}))
            .length
          process.stdout.write(
            JSON.stringify({ loaded, logSubmissionLoaded, testOptimizationModuleCount }),
            () => process.exit()
          )
        `
        const cases = [
          {
            entrypoint: repoRoot,
            callInit: 'true',
            environment: { DD_AGENTLESS_LOG_SUBMISSION_ENABLED: 'true' },
            expected: [false, false],
            expectedLogSubmissionLoaded: true,
            expectedTestOptimizationModuleCount: 0,
          },
          {
            entrypoint: path.join(repoRoot, 'ci/init'),
            callInit: 'false',
            expected: [true, true],
            expectedLogSubmissionLoaded: false,
          },
          {
            entrypoint: path.join(repoRoot, 'ci/init'),
            callInit: 'false',
            environment: { DD_AGENTLESS_LOG_SUBMISSION_ENABLED: 'true' },
            expected: [true, true],
            expectedLogSubmissionLoaded: true,
          },
          {
            entrypoint: path.join(repoRoot, 'ci/init'),
            callInit: 'false',
            environment: {
              DD_CIVISIBILITY_MANUAL_API_ENABLED: 'false',
              DD_TEST_FAILED_TEST_REPLAY_ENABLED: 'false',
            },
            expected: [false, false],
            expectedLogSubmissionLoaded: false,
          },
        ]

        for (const testCase of cases) {
          const result = spawnSync(process.execPath, ['--eval', script], {
            encoding: 'utf8',
            env: {
              ...process.env,
              DD_AGENTLESS_LOG_SUBMISSION_ENABLED: 'false',
              DD_API_KEY: 'test-api-key',
              DD_CIVISIBILITY_AGENTLESS_ENABLED: 'false',
              DD_CIVISIBILITY_ENABLED: 'true',
              DD_CIVISIBILITY_MANUAL_API_ENABLED: 'true',
              DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
              DD_REMOTE_CONFIGURATION_ENABLED: 'false',
              DD_TEST_FAILED_TEST_REPLAY_ENABLED: 'true',
              DD_TRACE_ENABLED: 'true',
              DD_TRACE_STARTUP_LOGS: 'false',
              DD_TRACE_TEST_CALL_INIT: testCase.callInit,
              DD_TRACE_TEST_ENTRYPOINT: testCase.entrypoint,
              ...testCase.environment,
            },
          })

          assert.strictEqual(result.status, 0, result.stderr)
          const { loaded, logSubmissionLoaded, testOptimizationModuleCount } = JSON.parse(result.stdout)
          assert.deepStrictEqual(loaded, testCase.expected)
          assert.strictEqual(logSubmissionLoaded, testCase.expectedLogSubmissionLoaded)
          if (testCase.expectedTestOptimizationModuleCount !== undefined) {
            assert.strictEqual(testOptimizationModuleCount, testCase.expectedTestOptimizationModuleCount)
          }
        }
      })

      for (const enabled of ['false', 'true', undefined]) {
        it(`keeps security and LLMObs products inactive with flags set to ${enabled ?? 'unset'}`, () => {
          const entrypoint = path.resolve(__dirname, '../../../ci/init')
          const modules = [
            require.resolve('../src/appsec'),
            require.resolve('../src/appsec/sdk'),
            require.resolve('../src/appsec/blocking'),
            require.resolve('../src/appsec/iast'),
            require.resolve('../src/appsec/iast/taint-tracking/rewriter'),
            require.resolve('../src/otel-thread-ctx'),
            require.resolve('../src/llmobs'),
            require.resolve('../src/llmobs/sdk'),
            require.resolve('../src/aiguard'),
            require.resolve('../src/aiguard/sdk'),
          ]
          const script = `
            const tracer = require(${JSON.stringify(entrypoint)})
            const appsec = tracer.appsec
            const llmobs = tracer.llmobs
            llmobs.enable({ mlApp: 'test-app' })
            const result = tracer.trace('test-operation', span => {
              const sameTracer = tracer.setUser({ id: 'test-user' }) === tracer
              appsec.trackCustomEvent('test-event', {})
              const llmobsResult = llmobs.trace({ kind: 'workflow', name: 'test-workflow' }, () => {
                return tracer.scope().active() === span ? 42 : 0
              })
              return {
                sameTracer,
                llmobsResult,
                userTagAbsent: span.context().getTag('usr.id') === undefined,
              }
            })
            tracer.aiguard.evaluate([]).then(evaluation => {
              process.stdout.write(JSON.stringify({
                ...result,
                aiGuardAction: evaluation.action,
                sameAppsec: appsec === tracer.appsec,
                sameLlmobs: llmobs === tracer.llmobs,
                llmobsEnabled: llmobs.enabled,
                loaded: ${JSON.stringify(modules)}.map(module => require.cache[module] !== undefined),
              }), () => process.exit(0))
            }).catch(error => { console.error(error); process.exit(1) })
          `
          const inherited = Object.fromEntries(Object.entries(process.env)
            .filter(([key]) => !/^(DD_|_DD_|OTEL_)/.test(key)))
          const result = spawnSync(process.execPath, ['--eval', script], {
            encoding: 'utf8',
            timeout: 10_000,
            env: {
              ...inherited,
              DD_INJECT_FORCE: process.env.DD_INJECT_FORCE,
              DD_APPSEC_ENABLED: enabled,
              DD_IAST_ENABLED: enabled,
              DD_LLMOBS_ENABLED: enabled,
              DD_LLMOBS_ML_APP: 'test-app',
              DD_AI_GUARD_ENABLED: enabled,
              DD_API_KEY: 'test-only-not-a-real-key',
              DD_APP_KEY: 'test-only-not-a-real-key',
              DD_AI_GUARD_ENDPOINT: 'http://127.0.0.1:1',
              DD_TRACE_AGENT_URL: 'http://127.0.0.1:1',
              DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
              DD_CRASHTRACKING_ENABLED: 'false',
              JEST_WORKER_ID: '1',
            },
          })

          assert.strictEqual(result.status, 0, result.stderr)
          assert.deepStrictEqual(JSON.parse(result.stdout), {
            sameTracer: true,
            userTagAbsent: true,
            sameAppsec: true,
            sameLlmobs: true,
            llmobsEnabled: false,
            llmobsResult: 42,
            aiGuardAction: 'ALLOW',
            loaded: modules.map(() => false),
          })
        })
      }

      it('does not load Dynamic Instrumentation while disabled', () => {
        proxy.init()

        sinon.assert.notCalled(dynamicInstrumentation.configure)
        sinon.assert.notCalled(dynamicInstrumentation.isStarted)
        sinon.assert.notCalled(dynamicInstrumentation.start)
        sinon.assert.notCalled(dynamicInstrumentation.stop)
      })

      it('starts and configures Dynamic Instrumentation when enabled', () => {
        config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED = true

        proxy.init()

        sinon.assert.calledOnceWithExactly(dynamicInstrumentation.start, config, rc)
        sinon.assert.calledOnceWithExactly(dynamicInstrumentation.configure, config)
      })

      it('should enable the IAST rewriter when IAST is enabled', () => {
        config.iast.DD_IAST_ENABLED = true

        proxy.init()

        sinon.assert.calledOnceWithExactly(rewriter.enable, config)
      })

      it('keeps tracing enabled when IAST fails to start', () => {
        const error = new Error('IAST failure')
        iast.enable = sinon.stub().throws(error)
        config.iast.DD_IAST_ENABLED = true

        proxy.init()

        sinon.assert.calledOnceWithExactly(log.error, '[IAST] Unable to start IAST, it stays disabled', error)
        sinon.assert.calledOnceWithExactly(tracer.configure, config)
        sinon.assert.calledOnceWithExactly(pluginManager.configure, config)
        sinon.assert.notCalled(rewriter.enable)
      })

      it('does not retry IAST on remote config updates after it fails to start', () => {
        iast.enable = sinon.stub().throws(new Error('IAST failure'))
        config.iast.DD_IAST_ENABLED = true

        proxy.init()
        const handleApmTracing = handlers.get('APM_TRACING')
        handleApmTracing(createApmTracingTransaction('iast-failed', { DD_TRACE_ENABLED: 'true' }))

        sinon.assert.calledOnce(iast.enable)
        sinon.assert.calledOnce(log.error)
        sinon.assert.calledTwice(pluginManager.configure)
      })

      const optionalDependencyCases = [
        {
          name: 'IAST',
          dependency: '@datadog/native-iast-taint-tracking',
          env: { DD_IAST_ENABLED: 'true' },
          error: /\[IAST\] Unable to start IAST, it stays disabled/,
        },
        {
          name: 'LLM Observability with the Agent',
          dependency: '@datadog/libdatadog',
          env: { DD_LLMOBS_ENABLED: 'true', DD_LLMOBS_AGENTLESS_ENABLED: 'false' },
        },
        {
          name: 'agentless APM',
          dependency: '@datadog/libdatadog',
          env: { DD_AGENTLESS_ENABLED: 'true', DD_API_KEY: 'test', DD_TRACE_FLUSH_INTERVAL: '0' },
          error: /Failed to send .* to the agentless intake/,
        },
        {
          name: 'agentless Remote Configuration',
          dependency: '@datadog/libdatadog',
          env: { DD_AGENTLESS_ENABLED: 'true', DD_API_KEY: 'test', DD_REMOTE_CONFIGURATION_ENABLED: 'true' },
          error: /\[RC\] Could not initialize agentless Remote Config; Remote Config is disabled/,
        },
        {
          name: 'OpenTelemetry logs',
          dependency: '@opentelemetry/api-logs',
          env: { DD_LOGS_OTEL_ENABLED: 'true' },
        },
        {
          name: 'OpenTelemetry logs and runtime metrics',
          dependency: '@opentelemetry/api',
          env: { DD_LOGS_OTEL_ENABLED: 'true', DD_METRICS_OTEL_ENABLED: 'true', DD_RUNTIME_METRICS_ENABLED: 'true' },
        },
      ]

      for (const { name, dependency, env, error } of optionalDependencyCases) {
        it(`traces integrations when ${name} cannot load ${dependency}`, () => {
          assertIntegrationWithoutDependency(dependency, env, error)
        })
      }

      /**
       * @param {string} dependency
       * @param {Record<string, string>} env
       * @param {RegExp} [error]
       */
      function assertIntegrationWithoutDependency (dependency, env, error) {
        const entry = require.resolve('..')
        const script = `
          const Module = require('node:module')
          const resolveFilename = Module._resolveFilename
          const dependency = ${JSON.stringify(dependency)}
          let dependencyRequests = 0
          Module._resolveFilename = function (request, ...args) {
            if (request === dependency || request.startsWith(dependency + '/')) {
              dependencyRequests++
              throw Object.assign(new Error('Cannot find module ' + request), { code: 'MODULE_NOT_FOUND' })
            }
            return resolveFilename.call(this, request, ...args)
          }

          const tracer = require(${JSON.stringify(entry)}).init()
          if (${env.DD_TRACE_FLUSH_INTERVAL === '0'}) {
            const assert = require('node:assert/strict')
            tracer.trace('first batch', () => {})
            const firstBatchRequests = dependencyRequests
            assert.ok(firstBatchRequests > 0)
            tracer.trace('second batch', () => {})
            assert.strictEqual(dependencyRequests, firstBatchRequests)
          }
          const http = require('node:http')
          const server = http.createServer((req, res) => {
            res.end(String(tracer.scope().active() !== null))
          })
          server.listen(0, '127.0.0.1', () => {
            http.get({ host: '127.0.0.1', port: server.address().port }, (res) => {
              let body = ''
              res.on('data', chunk => { body += chunk })
              res.on('end', () => process.stdout.write(body, () => process.exit()))
            })
          })
        `
        const result = spawnSync(process.execPath, ['--eval', script], {
          encoding: 'utf8',
          timeout: 10_000,
          env: {
            ...process.env,
            DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
            DD_REMOTE_CONFIGURATION_ENABLED: 'false',
            DD_TRACE_DEBUG: 'true',
            DD_TRACE_LOG_LEVEL: 'error',
            DD_TRACE_STARTUP_LOGS: 'false',
            ...env,
          },
        })

        assert.strictEqual(result.status, 0, result.stderr)
        assert.strictEqual(result.stdout, 'true', result.stderr)
        assert.doesNotMatch(result.stderr, /Error initializing tracer/)
        if (error) {
          assert.strictEqual(result.stderr.match(new RegExp(error, 'g'))?.length, 1, result.stderr)
          assert.ok(result.stderr.includes(`Cannot find module ${dependency}`), result.stderr)
        }
      }

      it('should not initialize twice', () => {
        proxy.init()
        proxy.init()

        sinon.assert.calledOnce(DatadogTracer)
        sinon.assert.calledOnce(RemoteConfig)
      })

      it('should not enable remote config when disabled', () => {
        config.remoteConfig.DD_REMOTE_CONFIGURATION_ENABLED = false

        proxy.init()

        sinon.assert.calledOnce(DatadogTracer)
        sinon.assert.notCalled(RemoteConfig)
      })

      it('preserves the no-op entrypoint for tracing opt-outs even when OTel signals are requested', () => {
        const repoRoot = path.resolve(__dirname, '../../..')
        const inactiveModules = ['remote_config', 'opentelemetry/logs', 'opentelemetry/metrics', 'debugger']
          .map(name => require.resolve(`../src/${name}`))
        const script = `
          const lines = []
          console.warn = line => lines.push(line)
          const tracer = require(${JSON.stringify(repoRoot)}).init({ startupLogs: true })
          const carrier = {}
          tracer.inject(tracer.startSpan('disabled'), 'text_map', carrier)
          process.stdout.write(JSON.stringify({
            loaded: ${JSON.stringify(inactiveModules)}.map(file => require.cache[file] !== undefined),
            lines,
            carrier,
          }), () => process.exit(0))
        `
        const inherited = Object.fromEntries(Object.entries(process.env)
          .filter(([name]) => !/^(DD_|_DD_|OTEL_)/.test(name)))
        for (const signal of ['LOGS', 'METRICS']) {
          for (const optOut of ['DD_TRACE_ENABLED', 'OTEL_TRACES_EXPORTER']) {
            for (const remoteConfig of [undefined, 'true']) {
              const result = spawnSync(process.execPath, ['--eval', script], {
                encoding: 'utf8',
                timeout: 10000,
                env: {
                  ...inherited,
                  [`DD_${signal}_OTEL_ENABLED`]: 'true',
                  [optOut]: optOut === 'DD_TRACE_ENABLED' ? 'false' : 'none',
                  DD_REMOTE_CONFIGURATION_ENABLED: remoteConfig,
                },
              })
              assert.strictEqual(result.status, 0, result.stderr)
              assert.deepStrictEqual(JSON.parse(result.stdout), {
                loaded: inactiveModules.map(() => false),
                lines: [],
                carrier: {},
              })
            }
          }
        }
      })

      it('should not initialize when disabled', () => {
        config.DD_TRACE_ENABLED = false

        proxy.init()

        sinon.assert.notCalled(DatadogTracer)
      })

      it('should not capture runtimeMetrics by default', () => {
        proxy.init()

        sinon.assert.notCalled(runtimeMetrics.start)
      })

      it('should subscribe to the profiling remote config product even when profiling is disabled', () => {
        proxy.init()

        sinon.assert.calledWith(rc.subscribeProducts, 'APM_PROFILING')
        const handleProfiling = handlers.get('APM_PROFILING')
        handleProfiling({
          toApply: [{
            product: 'APM_PROFILING',
            id: 'profiling-config',
            path: 'datadog/2/APM_PROFILING/profiling-config/config',
            file: { profilers: { heapSize: true } },
          }],
          toModify: [],
          toUnapply: [],
          ack: sinon.spy(),
          error: sinon.spy(),
        })

        // Nothing runs locally, so only the requested profile type is turned on. CPU time isn't mapped
        // where CPU profiling is unavailable, and allocations are turned off too where allocation
        // profiling is available; the profiling remote config spec covers both.
        sinon.assert.calledOnce(profiler.getRunningProfileTypes)
        sinon.assert.calledWith(
          config.setRemoteConfig,
          sinon.match({
            DD_PROFILING_WALLTIME_ENABLED: 'false',
            DD_PROFILING_CPU_ENABLED: cpuProfilingAvailable ? 'false' : undefined,
            DD_PROFILING_HEAP_ENABLED: 'true',
            DD_PROFILING_ENABLED: 'true',
          })
        )
      })

      it('should support applying remote config', () => {
        const conf = {}

        proxy.init()

        const handleApmTracing = handlers.get('APM_TRACING')
        handleApmTracing(createApmTracingTransaction('test-config', conf))

        sinon.assert.calledWith(config.setRemoteConfig, conf)
        sinon.assert.calledWith(tracer.configure, config)
        sinon.assert.calledWith(pluginManager.configure, config)
      })

      it('applies DD_DATA_STREAMS_ENABLED to the config before reconfiguring the tracer', () => {
        proxy.init()
        tracer.configure.resetHistory()

        const handleApmTracing = handlers.get('APM_TRACING')
        handleApmTracing(createApmTracingTransaction('dsm', { DD_DATA_STREAMS_ENABLED: 'true' }))

        sinon.assert.calledWith(config.setRemoteConfig, { DD_DATA_STREAMS_ENABLED: 'true' })
        sinon.assert.callOrder(config.setRemoteConfig, tracer.configure)
      })

      it('logs missing AI Guard configuration once across remote config updates', () => {
        config.DD_API_KEY = undefined
        config.tracing.DD_APM_TRACING_ENABLED = true

        proxy.init()

        const handleApmTracing = handlers.get('APM_TRACING')
        handleApmTracing(createApmTracingTransaction('aiguard-update-1', {}))
        handleApmTracing(createApmTracingTransaction('aiguard-update-2', {}, 'modify'))

        sinon.assert.calledOnce(log.error)
      })

      it('does not load Dynamic Instrumentation for a disabled remote config update', () => {
        config.setRemoteConfig.callsFake(conf => {
          config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED =
            conf.DD_DYNAMIC_INSTRUMENTATION_ENABLED === 'true'
        })
        proxy.init()

        const handleApmTracing = handlers.get('APM_TRACING')
        handleApmTracing(createApmTracingTransaction('debugger-disabled', {
          DD_DYNAMIC_INSTRUMENTATION_ENABLED: 'false',
        }))

        sinon.assert.notCalled(dynamicInstrumentation.configure)
        sinon.assert.notCalled(dynamicInstrumentation.isStarted)
        sinon.assert.notCalled(dynamicInstrumentation.start)
        sinon.assert.notCalled(dynamicInstrumentation.stop)
      })

      it('loads Dynamic Instrumentation when remote config enables it', () => {
        config.setRemoteConfig.callsFake(conf => {
          config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED =
            conf.DD_DYNAMIC_INSTRUMENTATION_ENABLED === 'true'
        })
        proxy.init()

        const handleApmTracing = handlers.get('APM_TRACING')
        handleApmTracing(createApmTracingTransaction('debugger-enabled', {
          DD_DYNAMIC_INSTRUMENTATION_ENABLED: 'true',
        }))

        sinon.assert.calledOnce(dynamicInstrumentation.isStarted)
        sinon.assert.calledOnceWithExactly(dynamicInstrumentation.start, config, rc)
        sinon.assert.notCalled(dynamicInstrumentation.configure)
        sinon.assert.notCalled(dynamicInstrumentation.stop)
      })

      it('should support enabling debug logs for tracer flares', () => {
        const logLevel = 'debug'

        proxy.init()

        const handleAgentConfig = handlers.get('AGENT_CONFIG')
        handleAgentConfig('apply', {
          config: {
            log_level: logLevel,
          },
          name: 'flare-log-level.debug',
        })

        sinon.assert.calledWith(flare.enable, config)
        sinon.assert.calledWith(flare.prepare, logLevel)
      })

      it('should support sending tracer flares', () => {
        const task = {
          case_id: '111',
          hostname: 'myhostname',
          user_handle: 'user.name@datadoghq.com',
        }

        proxy.init()

        const handleAgentTask = handlers.get('AGENT_TASK')
        handleAgentTask('apply', {
          args: task,
          task_type: 'tracer_flare',
          uuid: 'd53fc8a4-8820-47a2-aa7d-d565582feb81',
        })

        sinon.assert.calledWith(flare.enable, config)
        sinon.assert.calledWith(flare.send, task)
      })

      it('should cleanup flares when the config is removed', () => {
        const conf = {
          config: {
            log_level: 'debug',
          },
          name: 'flare-log-level.debug',
        }

        proxy.init()

        const handleAgentConfig = handlers.get('AGENT_CONFIG')
        handleAgentConfig('apply', conf)
        handleAgentConfig('unapply', conf)

        sinon.assert.called(flare.disable)
      })

      it('does not load OpenFeature before application access', () => {
        config.featureFlags.DD_FEATURE_FLAGS_ENABLED = true

        proxy.init()

        const descriptor = Reflect.getOwnPropertyDescriptor(proxy, 'openfeature')
        assert.strictEqual(typeof descriptor.get, 'function')
        sinon.assert.notCalled(OpenFeatureProvider)
        sinon.assert.notCalled(openfeature.enable)
      })

      it('keeps one provider and the flag selection of the first init for the process', () => {
        config.featureFlags.DD_FEATURE_FLAGS_ENABLED = true
        const options = { featureFlags: { flagSelection: { tags: ['first'] } } }

        proxy.init(options)
        const provider = proxy.openfeature
        proxy.init({ featureFlags: { flagSelection: { tags: ['second'] } } })

        assert.strictEqual(proxy.openfeature, provider)
        sinon.assert.calledOnceWithExactly(Config, options)
        sinon.assert.calledOnceWithExactly(OpenFeatureProvider, sinon.match.any, config)
      })

      it('does not enable OpenFeature when provider construction fails', () => {
        config.featureFlags.DD_FEATURE_FLAGS_ENABLED = true
        OpenFeatureProvider.throws(new Error('provider unavailable'))

        proxy.init()

        assert.throws(() => proxy.openfeature, /provider unavailable/)
        sinon.assert.notCalled(openfeature.enable)
      })

      it('should setup FFE_FLAGS product handler when openfeature provider is enabled', () => {
        config.featureFlags.DD_FEATURE_FLAGS_ENABLED = true
        config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE = 'remote_config'

        proxy.init()
        proxy.openfeature // Trigger lazy loading

        const flagConfig = { flags: { 'test-flag': {} } }
        const handleFfeFlags = handlers.get('FFE_FLAGS')
        handleFfeFlags('apply', flagConfig)

        sinon.assert.calledWith(openfeatureProvider.setConfiguration, flagConfig)
      })

      it('applies FFE_FLAGS while tracing is disabled', () => {
        config.DD_TRACE_ENABLED = false
        config.featureFlags.DD_FEATURE_FLAGS_ENABLED = true
        config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE = 'remote_config'

        proxy.init()

        const flagConfig = { flags: { 'test-flag': {} } }
        const handleFfeFlags = handlers.get('FFE_FLAGS')
        handleFfeFlags('apply', flagConfig)

        sinon.assert.notCalled(DatadogTracer)
        sinon.assert.calledOnce(OpenFeatureProvider)
        sinon.assert.calledOnceWithExactly(openfeatureProvider.setConfiguration, flagConfig)
      })

      it('should not setup FFE_FLAGS Remote Config when Feature Flags are disabled', () => {
        proxy.init()

        assert.strictEqual(handlers.has('FFE_FLAGS'), false)
        sinon.assert.neverCalledWith(
          rc.updateCapabilities,
          RemoteConfigCapabilities.FFE_FLAG_CONFIGURATION_RULES,
          true
        )
      })

      it('should handle FFE_FLAGS modify action', () => {
        config.featureFlags.DD_FEATURE_FLAGS_ENABLED = true
        config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE = 'remote_config'

        proxy.init()
        proxy.openfeature // Trigger lazy loading

        const flagConfig = { flags: { 'modified-flag': {} } }
        const handleFfeFlags = handlers.get('FFE_FLAGS')
        handleFfeFlags('modify', flagConfig)

        sinon.assert.calledWith(openfeatureProvider.setConfiguration, flagConfig)
      })

      it('keeps OpenFeature bound to the provider receiving FFE_FLAGS after tracing reconfigures', () => {
        config.featureFlags.DD_FEATURE_FLAGS_ENABLED = true
        config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE = 'remote_config'

        proxy.init()
        const boundProvider = proxy.openfeature

        const handleApmTracing = handlers.get('APM_TRACING')
        handleApmTracing(createApmTracingTransaction('ffe-reconfig', { DD_TRACE_ENABLED: 'true' }, 'modify'))

        const flagConfig = { flags: { 'test-flag': {} } }
        const handleFfeFlags = handlers.get('FFE_FLAGS')
        handleFfeFlags('apply', flagConfig)

        sinon.assert.calledOnce(OpenFeatureProvider)
        assert.strictEqual(proxy.openfeature, boundProvider)
        sinon.assert.calledOnceWithExactly(boundProvider.setConfiguration, flagConfig)
      })

      it('keeps OpenFeature active while tracing is disabled and re-enabled', () => {
        config.featureFlags.DD_FEATURE_FLAGS_ENABLED = true
        config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE = 'remote_config'
        /** @param {{ DD_TRACE_ENABLED: string }} remoteConfig */
        config.setRemoteConfig = remoteConfig => {
          config.DD_TRACE_ENABLED = remoteConfig.DD_TRACE_ENABLED === 'true'
        }

        proxy.init()

        const provider = proxy.openfeature
        const handleApmTracing = handlers.get('APM_TRACING')
        handleApmTracing(createApmTracingTransaction('ffe-disable', { DD_TRACE_ENABLED: 'false' }))
        handleApmTracing(createApmTracingTransaction('ffe-enable', { DD_TRACE_ENABLED: 'true' }, 'modify'))

        assert.strictEqual(proxy.openfeature, provider)
        sinon.assert.calledOnce(OpenFeatureProvider)
        sinon.assert.calledOnce(openfeature.enable)
        sinon.assert.notCalled(openfeature.disable)
      })

      it('should re-enable AI Guard when remote config re-enables tracing', () => {
        /** @param {{ DD_TRACE_ENABLED: string }} remoteConfig */
        config.setRemoteConfig = remoteConfig => {
          config.DD_TRACE_ENABLED = remoteConfig.DD_TRACE_ENABLED === 'true'
        }

        proxy.init()
        const sdk = proxy.aiguard

        const handleApmTracing = handlers.get('APM_TRACING')
        handleApmTracing(createApmTracingTransaction('aiguard-disable', { DD_TRACE_ENABLED: 'false' }))
        handleApmTracing(createApmTracingTransaction('aiguard-enable', { DD_TRACE_ENABLED: 'true' }, 'modify'))

        assert.strictEqual(proxy.aiguard, sdk)
        sinon.assert.calledOnce(AIGuardSdk)
        sinon.assert.calledTwice(aiguard.enable)
        sinon.assert.calledOnce(aiguard.disable)
      })

      it('should support applying remote config', () => {
        const RemoteConfigProxy = proxyquire('../src/proxy', {
          './tracer': DatadogTracer,
          './aiguard': aiguard,
          './aiguard/sdk': AIGuardSdk,
          './appsec': appsec,
          './appsec/iast': iast,
          './remote_config': RemoteConfig,
          './appsec/sdk': AppsecSdk,
        })

        const remoteConfigProxy = new RemoteConfigProxy()
        remoteConfigProxy.init()
        remoteConfigProxy.appsec // Eagerly trigger lazy loading.
        sinon.assert.calledOnce(DatadogTracer)
        sinon.assert.calledOnce(AppsecSdk)
        sinon.assert.notCalled(appsec.enable)
        sinon.assert.notCalled(iast.enable)

        let conf = { DD_TRACE_ENABLED: 'false' }
        const handleApmTracing = handlers.get('APM_TRACING')
        handleApmTracing(createApmTracingTransaction('test-config-1', conf))
        sinon.assert.notCalled(appsec.disable)
        sinon.assert.notCalled(iast.disable)

        conf = { DD_TRACE_ENABLED: 'true' }
        handleApmTracing(createApmTracingTransaction('test-config-1', conf, 'modify'))
        sinon.assert.calledOnce(DatadogTracer)
        sinon.assert.calledOnce(AppsecSdk)
        sinon.assert.notCalled(appsec.enable)
        sinon.assert.notCalled(iast.enable)
      })

      it('should support applying remote config (only call disable if enabled before)', () => {
        const RemoteConfigProxy = proxyquire('../src/proxy', {
          './tracer': DatadogTracer,
          './config': Config,
          './aiguard': aiguard,
          './aiguard/sdk': AIGuardSdk,
          './appsec': appsec,
          './appsec/iast': iast,
          './remote_config': RemoteConfig,
          './appsec/sdk': AppsecSdk,
        })

        config.telemetry = {}
        config.appsec.DD_APPSEC_ENABLED = true
        config.iast.DD_IAST_ENABLED = true
        config.setRemoteConfig = conf => {
          config.DD_TRACE_ENABLED = conf.DD_TRACE_ENABLED === 'true'
        }

        const remoteConfigProxy = new RemoteConfigProxy()
        remoteConfigProxy.init()

        sinon.assert.calledOnceWithExactly(appsec.enable, config)
        sinon.assert.calledOnceWithExactly(iast.enable, config, tracer)

        let conf = { DD_TRACE_ENABLED: 'false' }
        const handleApmTracing = handlers.get('APM_TRACING')
        handleApmTracing(createApmTracingTransaction('test-config-2', conf))
        sinon.assert.called(appsec.disable)
        sinon.assert.called(iast.disable)

        conf = { DD_TRACE_ENABLED: 'true' }
        handleApmTracing(createApmTracingTransaction('test-config-2', conf, 'modify'))
        sinon.assert.calledTwice(appsec.enable)
        sinon.assert.calledWithExactly(appsec.enable.secondCall, config)
        sinon.assert.calledTwice(iast.enable)
        sinon.assert.calledWithExactly(iast.enable.secondCall, config, tracer)
      })

      it('should start capturing runtimeMetrics when configured', () => {
        config.runtimeMetrics.DD_RUNTIME_METRICS_ENABLED = true

        proxy.init()

        sinon.assert.called(runtimeMetrics.start)
      })

      it('registers the runtime metrics flush with the serverless lifecycle', () => {
        config.runtimeMetrics.DD_RUNTIME_METRICS_ENABLED = true
        const done = sinon.spy()

        proxy.init()
        registerTelemetryFlusher.firstCall.args[0](done)

        sinon.assert.calledOnceWithExactly(runtimeMetrics.flush, done)
      })

      it('registers Vercel telemetry retention when tracing is disabled', () => {
        config.DD_TRACE_ENABLED = false

        proxy.init()

        sinon.assert.calledOnce(initializeServerlessTelemetry)
        const telemetry = initializeServerlessTelemetry.firstCall.args[0]
        assert.strictEqual(typeof telemetry.flushAll, 'function')
        const done = sinon.spy()
        telemetry.flushAll(done)
        sinon.assert.calledOnceWithExactly(flushServerlessTelemetry, done, undefined)
      })

      it('does not create a lifecycle owner outside a retention platform', () => {
        supportsServerlessTelemetryRetention.returns(false)
        proxy = new ProxyClass()

        proxy.init()

        assert.strictEqual(proxy._serverlessTelemetry, undefined)
        sinon.assert.calledWithExactly(initializeServerlessTelemetry, undefined)
      })

      it('should expose noop metrics methods prior to initialization', () => {
        proxy.dogstatsd.increment('foo')
      })

      it('should expose noop metrics methods after init when unconfigured', () => {
        config.dogstatsd = null

        proxy.init()

        proxy.dogstatsd.increment('foo')
      })

      it('should expose noop metrics methods in agentless mode', () => {
        config.DD_AGENTLESS_ENABLED = true
        config.dogstatsd = {
          DD_DOGSTATSD_HOST: 'localhost',
          DD_DOGSTATSD_PORT: 9876,
        }

        proxy.init()
        proxy.dogstatsd.increment('foo')

        assert.strictEqual(dogStatsD._config(), undefined)
        sinon.assert.calledOnceWithExactly(noopDogStatsDClient.increment, 'foo')
      })

      it('should expose real metrics methods after init when configured', () => {
        config.dogstatsd = {
          DD_DOGSTATSD_HOST: 'localhost',
          DD_DOGSTATSD_PORT: 9876,
        }
        config.resource.DD_TAGS = {
          service: 'photos',
          env: 'prod',
          version: '1.2.3',
        }

        proxy.init()
        proxy.dogstatsd.increment('foo', 10, { alpha: 'bravo' })

        const incs = dogStatsD._increments()

        assert.strictEqual(dogStatsD._config().dogstatsd.DD_DOGSTATSD_HOST, 'localhost')
        assert.strictEqual(incs.length, 1)
        assert.strictEqual(incs[0][0], 'foo')
        assert.strictEqual(incs[0][1], 10)
        assert.deepStrictEqual(incs[0][2], { alpha: 'bravo' })
      })

      it('should enable appsec when explicitly configured to true', () => {
        config.appsec = { DD_APPSEC_ENABLED: true }

        proxy.init()

        sinon.assert.called(appsec.enable)
      })

      it('should not enable appsec when explicitly configured to false', () => {
        config.appsec = { DD_APPSEC_ENABLED: false }

        proxy.init()

        sinon.assert.notCalled(appsec.enable)
      })

      it('should start the thread context writer when enabled', () => {
        config.DD_TRACE_OTEL_CTX_ENABLED = true

        proxy.init()

        sinon.assert.calledOnce(otelThreadCtx.start)
      })

      it('should not start the thread context writer when disabled', () => {
        config.DD_TRACE_OTEL_CTX_ENABLED = false

        proxy.init()

        sinon.assert.notCalled(otelThreadCtx.start)
      })

      it('should enable iast when configured', () => {
        config.iast = { DD_IAST_ENABLED: true }

        proxy.init()

        sinon.assert.calledOnce(iast.enable)
      })

      it('should not enable iast when it is not configured', () => {
        config.iast = {}

        proxy.init()

        sinon.assert.notCalled(iast.enable)
      })

      it('should publish the config on the config-update channel during init', () => {
        const configUpdateChannel = dc.channel('datadog:config:update')
        const subscriber = sinon.spy()
        configUpdateChannel.subscribe(subscriber)

        try {
          proxy.init()

          sinon.assert.calledOnce(subscriber)
          assert.strictEqual(subscriber.firstCall.args[0], config)
        } finally {
          configUpdateChannel.unsubscribe(subscriber)
        }
      })

      it('should preserve profiling label APIs in Test Optimization', () => {
        config.isCiVisibility = true
        config.telemetry = { DD_INSTRUMENTATION_TELEMETRY_ENABLED: false }
        proxy.init()

        sinon.assert.notCalled(log.error)
        const keys = ['test-label']
        const labels = { 'test-label': 'test-value' }
        const callback = sinon.stub().returns(42)

        proxy.profiling.setCustomLabelKeys(keys)
        assert.strictEqual(proxy.profiling.runWithLabels(labels, callback), 42)

        sinon.assert.calledOnceWithExactly(profiler.setCustomLabelKeys, keys)
        sinon.assert.calledOnceWithExactly(profiler.runWithLabels, labels, callback)
        sinon.assert.calledOnce(callback)
      })

      it('should resolve profilerStarted() from the profiler module', async () => {
        proxy.init()

        assert.strictEqual(await proxy.profilerStarted(), true)
        sinon.assert.calledOnce(profiler.isStarted)
      })

      it('should throw when profilerStarted() is called before init()', () => {
        assert.throws(
          () => proxy.profilerStarted(),
          { message: 'profilerStarted() must be called after init()' }
        )
      })

      it('should start telemetry without product metadata for ordinary tracing', () => {
        proxy.init()

        sinon.assert.calledOnceWithExactly(telemetry.start, config, pluginManager, undefined)
      })

      for (const enabled of [true, false]) {
        it(`provides Test Optimization log metadata only with telemetry enabled (${enabled})`, () => {
          config.isCiVisibility = true
          config.telemetry = { DD_INSTRUMENTATION_TELEMETRY_ENABLED: enabled }

          proxy.init()

          const options = telemetry.start.firstCall.args[2]
          if (enabled) {
            assert.deepStrictEqual(options, {
              tags: 'test_optimization_enabled:true',
            })
          } else {
            assert.strictEqual(options, undefined)
          }
        })
      }

      it('should configure standalone', () => {
        const standalone = {
          configure: sinon.stub(),
        }

        const options = {}
        const DatadogProxy = proxyquire('../src/proxy', {
          './tracer': DatadogTracer,
          './config': Config,
          './aiguard': aiguard,
          './aiguard/sdk': AIGuardSdk,
          './appsec': appsec,
          './appsec/iast': iast,
          './remote_config': RemoteConfig,
          './appsec/sdk': AppsecSdk,
          './standalone': standalone,
          './telemetry': telemetry,
        })

        const proxy = new DatadogProxy()
        proxy.init(options)
        proxy.appsec // Eagerly trigger lazy loading.

        const config = AppsecSdk.firstCall.args[1]
        sinon.assert.calledOnceWithExactly(standalone.configure, config)
      })
    })

    describe('trace', () => {
      it('should call the underlying NoopTracer', () => {
        const callback = () => 'test'
        const returnValue = proxy.trace('a', 'b', callback)

        sinon.assert.calledWith(noop.trace, 'a', 'b', callback)
        assert.strictEqual(returnValue, 'test')
      })

      it('should work without options', () => {
        const callback = () => 'test'
        const returnValue = proxy.trace('a', callback)

        sinon.assert.calledWith(noop.trace, 'a', {}, callback)
        assert.strictEqual(returnValue, 'test')
      })

      it('should ignore calls without an invalid callback', () => {
        proxy.wrap('a', 'b')

        sinon.assert.notCalled(noop.trace)
      })
    })

    describe('wrap', () => {
      it('should call the underlying NoopTracer', () => {
        const callback = () => 'test'
        const returnValue = proxy.wrap('a', 'b', callback)

        sinon.assert.calledWith(noop.wrap, 'a', 'b', callback)
        assert.strictEqual(returnValue, 'fn')
      })

      it('should work without options', () => {
        const callback = () => 'test'
        const returnValue = proxy.wrap('a', callback)

        sinon.assert.calledWith(noop.wrap, 'a', {}, callback)
        assert.strictEqual(returnValue, 'fn')
      })

      it('should ignore calls without an invalid callback', () => {
        const returnValue = proxy.wrap('a', 'b')

        sinon.assert.notCalled(noop.wrap)
        assert.strictEqual(returnValue, 'b')
      })
    })

    describe('startSpan', () => {
      it('should call the underlying NoopTracer', () => {
        const returnValue = proxy.startSpan('a', 'b', 'c')

        sinon.assert.calledWith(noop.startSpan, 'a', 'b', 'c')
        assert.strictEqual(returnValue, 'span')
      })
    })

    describe('inject', () => {
      it('should call the underlying NoopTracer without exposing its return value', () => {
        const returnValue = proxy.inject('a', 'b', 'c')

        sinon.assert.calledWith(noop.inject, 'a', 'b', 'c')
        assert.strictEqual(returnValue, undefined)
      })
    })

    describe('extract', () => {
      it('should call the underlying NoopTracer', () => {
        const returnValue = proxy.extract('a', 'b', 'c')

        sinon.assert.calledWith(noop.extract, 'a', 'b', 'c')
        assert.strictEqual(returnValue, 'spanContext')
      })
    })

    describe('setUrl', () => {
      it('should call the underlying DatadogTracer', () => {
        const returnValue = proxy.setUrl('http://example.com')

        sinon.assert.calledWith(noop.setUrl, 'http://example.com')
        assert.strictEqual(returnValue, proxy)
      })
    })

    describe('baggage', () => {
      afterEach(() => {
        proxy.removeAllBaggageItems()
      })

      describe('setBaggageItem', () => {
        it('should set a baggage item', () => {
          const baggage = proxy.setBaggageItem('key', 'value')
          assert.deepStrictEqual(baggage, { key: 'value' })
        })

        it('should merge with existing baggage items', () => {
          proxy.setBaggageItem('key1', 'value1')
          const baggage = proxy.setBaggageItem('key2', 'value2')
          assert.deepStrictEqual(baggage, { key1: 'value1', key2: 'value2' })
        })

        it('should ignore invalid key or value', () => {
          proxy.setBaggageItem(null, 'value')
          proxy.setBaggageItem(123, 'value')

          // Valid
          proxy.setBaggageItem('key1', 'value1')

          proxy.setBaggageItem('key2', 333)
          const baggage = proxy.setBaggageItem('key3', {})

          assert.deepStrictEqual(baggage, { key1: 'value1' })
        })
      })

      describe('getBaggageItem', () => {
        it('should get a baggage item', () => {
          proxy.setBaggageItem('key', 'value')
          assert.strictEqual(proxy.getBaggageItem('key'), 'value')
        })

        it('should return undefined for non-existent items', () => {
          assert.strictEqual(proxy.getBaggageItem('missing'), undefined)
        })
      })

      describe('getAllBaggageItems', () => {
        it('should get all baggage items', () => {
          proxy.setBaggageItem('key1', 'value1')
          proxy.setBaggageItem('key2', 'value2')
          assert.deepStrictEqual(proxy.getAllBaggageItems(), { key1: 'value1', key2: 'value2' })
        })

        it('should return empty object when no items exist', () => {
          assert.deepStrictEqual(proxy.getAllBaggageItems(), {})
        })
      })

      describe('removeBaggageItem', () => {
        it('should remove a specific baggage item', () => {
          proxy.setBaggageItem('key1', 'value1')
          proxy.setBaggageItem('key2', 'value2')
          const baggage = proxy.removeBaggageItem('key1')
          assert.deepStrictEqual(baggage, { key2: 'value2' })
        })

        it('should handle removing non-existent items', () => {
          proxy.setBaggageItem('key', 'value')
          const baggage = proxy.removeBaggageItem('missing')
          assert.deepStrictEqual(baggage, { key: 'value' })
        })

        it('should not replace the store on invalid keys', () => {
          proxy.setBaggageItem('key', 'value')
          const before = proxy.getAllBaggageItems()
          proxy.removeBaggageItem(null)
          proxy.removeBaggageItem(123)
          proxy.removeBaggageItem('')
          assert.strictEqual(proxy.getAllBaggageItems(), before)
        })
      })

      describe('removeAllBaggageItems', () => {
        it('should remove all baggage items', () => {
          proxy.setBaggageItem('key1', 'value1')
          proxy.setBaggageItem('key2', 'value2')
          const baggage = proxy.removeAllBaggageItems()
          assert.deepStrictEqual(baggage, {})
        })
      })

      describe('immutability', () => {
        it('should freeze every store handed out', () => {
          const allItems = proxy.getAllBaggageItems()
          assert.ok(Object.isFrozen(allItems), `Expected frozen, got ${inspect(allItems)}`)
          const setItem = proxy.setBaggageItem('key', 'value')
          assert.ok(Object.isFrozen(setItem), `Expected frozen, got ${inspect(setItem)}`)
          const removeItem = proxy.removeBaggageItem('key')
          assert.ok(Object.isFrozen(removeItem), `Expected frozen, got ${inspect(removeItem)}`)
          const removeAll = proxy.removeAllBaggageItems()
          assert.ok(Object.isFrozen(removeAll), `Expected frozen, got ${inspect(removeAll)}`)
        })

        it('should refuse mutation through the returned reference', () => {
          const baggage = proxy.setBaggageItem('key', 'value')
          assert.throws(() => { baggage.key = 'tampered' }, TypeError)
          assert.throws(() => { baggage.added = 'value' }, TypeError)
          assert.deepStrictEqual(proxy.getAllBaggageItems(), { key: 'value' })
        })
      })
    })

    describe('appsec', () => {
      describe('trackUserLoginSuccessEvent', () => {
        it('should call the underlying NoopAppsecSdk method', () => {
          const user = { id: 'user_id' }
          const metadata = { metakey1: 'metavalue1' }
          proxy.appsec.trackUserLoginSuccessEvent(user, metadata)
          sinon.assert.calledOnceWithExactly(noopAppsecSdk.trackUserLoginSuccessEvent, user, metadata)
        })
      })

      describe('trackUserLoginFailureEvent', () => {
        it('should call the underlying NoopAppsecSdk method', () => {
          const userId = 'user_id'
          const exists = true
          const metadata = { metakey1: 'metavalue1' }
          proxy.appsec.trackUserLoginFailureEvent(userId, exists, metadata)
          sinon.assert.calledOnceWithExactly(noopAppsecSdk.trackUserLoginFailureEvent, userId, exists, metadata)
        })
      })

      describe('trackCustomEvent', () => {
        it('should call the underlying NoopAppsecSdk method', () => {
          const eventName = 'custom_event'
          const metadata = { metakey1: 'metavalue1' }
          proxy.appsec.trackCustomEvent(eventName, metadata)
          sinon.assert.calledOnceWithExactly(noopAppsecSdk.trackCustomEvent, eventName, metadata)
        })
      })
    })

    describe('dogstatsd', () => {
      it('should not throw when calling noop methods', () => {
        proxy.dogstatsd.increment('inc')
        sinon.assert.calledWith(noopDogStatsDClient.increment, 'inc')
        proxy.dogstatsd.decrement('dec')
        sinon.assert.calledWith(noopDogStatsDClient.decrement, 'dec')
        proxy.dogstatsd.distribution('dist')
        sinon.assert.calledWith(noopDogStatsDClient.distribution, 'dist')
        proxy.dogstatsd.histogram('hist')
        sinon.assert.calledWith(noopDogStatsDClient.histogram, 'hist')
        proxy.dogstatsd.flush()
        sinon.assert.called(noopDogStatsDClient.flush)
      })
    })
  })

  describe('aiguard', () => {
    describe('evaluate', () => {
      it('should call the underlying NoopAIGuardSdk method', () => {
        const messages = [{ role: 'user', content: 'What day is today?' }]
        proxy.aiguard.evaluate(messages)
        sinon.assert.calledOnceWithExactly(noopAiguardSdk.evaluate, messages)
      })
    })
  })

  describe('initialized', () => {
    beforeEach(() => {
      proxy.init()
    })

    describe('trace', () => {
      it('should call the underlying DatadogTracer', () => {
        const callback = () => 'test'
        const returnValue = proxy.trace('a', 'b', callback)

        sinon.assert.calledWith(tracer.trace, 'a', 'b', callback)
        assert.strictEqual(returnValue, 'test')
      })

      it('should work without options', () => {
        const callback = () => 'test'
        const returnValue = proxy.trace('a', callback)

        sinon.assert.calledWith(tracer.trace, 'a', {}, callback)
        assert.strictEqual(returnValue, 'test')
      })
    })

    describe('wrap', () => {
      it('should call the underlying DatadogTracer', () => {
        const callback = () => 'test'
        const returnValue = proxy.wrap('a', 'b', callback)

        sinon.assert.calledWith(tracer.wrap, 'a', 'b', callback)
        assert.strictEqual(returnValue, 'fn')
      })

      it('should work without options', () => {
        const callback = () => 'test'
        const returnValue = proxy.wrap('a', callback)

        sinon.assert.calledWith(tracer.wrap, 'a', {}, callback)
        assert.strictEqual(returnValue, 'fn')
      })
    })

    describe('startSpan', () => {
      it('should call the underlying DatadogTracer', () => {
        const returnValue = proxy.startSpan('a', 'b', 'c')

        sinon.assert.calledWith(tracer.startSpan, 'a', 'b', 'c')
        assert.strictEqual(returnValue, 'span')
      })
    })

    describe('inject', () => {
      it('should call the underlying DatadogTracer without exposing its return value', () => {
        const returnValue = proxy.inject('a', 'b', 'c')

        sinon.assert.calledWith(tracer.inject, 'a', 'b', 'c')
        assert.strictEqual(returnValue, undefined)
      })
    })

    describe('extract', () => {
      it('should call the underlying DatadogTracer', () => {
        const returnValue = proxy.extract('a', 'b', 'c')

        sinon.assert.calledWith(tracer.extract, 'a', 'b', 'c')
        assert.strictEqual(returnValue, 'spanContext')
      })
    })

    describe('setUrl', () => {
      it('should call the underlying DatadogTracer', () => {
        const returnValue = proxy.setUrl('http://example.com')

        sinon.assert.calledWith(tracer.setUrl, 'http://example.com')
        assert.strictEqual(returnValue, proxy)
      })
    })

    describe('appsec', () => {
      describe('trackUserLoginSuccessEvent', () => {
        it('should call the underlying AppsecSdk method', () => {
          const user = { id: 'user_id' }
          const metadata = { metakey1: 'metavalue1' }
          proxy.appsec.trackUserLoginSuccessEvent(user, metadata)
          sinon.assert.calledOnceWithExactly(appsecSdk.trackUserLoginSuccessEvent, user, metadata)
        })
      })

      describe('trackUserLoginFailureEvent', () => {
        it('should call the underlying AppsecSdk method', () => {
          const userId = 'user_id'
          const exists = true
          const metadata = { metakey1: 'metavalue1' }
          proxy.appsec.trackUserLoginFailureEvent(userId, exists, metadata)
          sinon.assert.calledOnceWithExactly(appsecSdk.trackUserLoginFailureEvent, userId, exists, metadata)
        })
      })

      describe('trackCustomEvent', () => {
        it('should call the underlying AppsecSdk method', () => {
          const eventName = 'custom_event'
          const metadata = { metakey1: 'metavalue1' }
          proxy.appsec.trackCustomEvent(eventName, metadata)
          sinon.assert.calledOnceWithExactly(appsecSdk.trackCustomEvent, eventName, metadata)
        })
      })
    })

    describe('aiguard', () => {
      describe('evaluate', () => {
        it('should call the underlying NoopAIGuardSdk method', () => {
          const messages = [{ role: 'user', content: 'What day is today?' }]
          proxy.aiguard.evaluate(messages)
          sinon.assert.calledOnceWithExactly(aiguardSdk.evaluate, messages)
        })
      })
    })
  })

  describe('MicroVM identity reset', () => {
    let channelMock
    let diagnosticsChannelMock
    let microProxy
    let storeConfig
    let uuidStub
    let buildProxy
    let id
    let randomFillSync
    let libdatadogExtras
    let httpEmit
    let httpsEmit
    let httpServerProto
    let httpsServerProto

    beforeEach(() => {
      uuidStub = sinon.stub().returns('00000000-0000-4000-8000-000000000000')
      randomFillSync = sinon.stub().callsFake(data => data.fill(randomFillSync.callCount))
      id = proxyquire('../src/id', { crypto: { randomFillSync } })

      channelMock = {
        subscribe: sinon.stub(),
        unsubscribe: sinon.stub(),
        publish: sinon.stub(),
      }
      httpEmit = sinon.stub().returns('http-emit-result')
      httpsEmit = sinon.stub().returns('https-emit-result')
      httpServerProto = { emit: httpEmit }
      httpsServerProto = { emit: httpsEmit }

      const microVmChannelNames = new Set([
        'http.server.request.start',
        'datadog:identity:update',
        'datadog:identity:refresh',
      ])
      const otherChannelMocks = new Map()

      diagnosticsChannelMock = {
        channel: sinon.stub().callsFake((name) => {
          if (microVmChannelNames.has(name)) return channelMock
          if (!otherChannelMocks.has(name)) {
            otherChannelMocks.set(name, { subscribe: sinon.stub(), unsubscribe: sinon.stub(), publish: sinon.stub() })
          }
          return otherChannelMocks.get(name)
        }),
      }
      storeConfig = sinon.stub().returns({})
      libdatadogExtras = { '@noCallThru': true, maybeLoad: sinon.stub() }

      buildProxy = (
        nodeBundlesOpenssl = false,
        extras = libdatadogExtras,
        serverless = {}
      ) => new (proxyquire('../src/proxy', {
        './tracer': DatadogTracer,
        './noop/proxy': NoopProxy,
        './config': Config,
        './id': id,
        './plugin_manager': PluginManager,
        './runtime_metrics': runtimeMetrics,
        './log': log,
        './profiler': profiler,
        './tracer_metadata': storeConfig,
        '@datadog/libdatadog-extras': extras,
        './aiguard': aiguard,
        './serverless': {
          IS_AWS_LAMBDA_MICROVM: true,
          IS_SERVERLESS: true,
          NODE_BUNDLES_OPENSSL: nodeBundlesOpenssl,
          ...serverless,
        },
        './appsec': appsec,
        './appsec/iast': iast,
        './telemetry': telemetry,
        './remote_config': RemoteConfig,
        './aiguard/sdk': AIGuardSdk,
        './appsec/sdk': AppsecSdk,
        './dogstatsd': dogStatsD,
        './noop/dogstatsd': NoopDogStatsDClient,
        './flare': flare,
        './openfeature': openfeature,
        './openfeature/flagging_provider': OpenFeatureProvider,
        http: { Server: { prototype: httpServerProto } },
        https: { Server: { prototype: httpsServerProto } },
        'dc-polyfill': diagnosticsChannelMock,
        '../../../vendor/dist/crypto-randomuuid': uuidStub,
      }))()

      microProxy = buildProxy()
    })

    it('should register the MicroVM hook when env var is set', () => {
      microProxy.init()

      sinon.assert.calledWith(diagnosticsChannelMock.channel, 'http.server.request.start')
      sinon.assert.calledOnce(channelMock.subscribe)
    })

    it('should keep the MicroVM identity refresh when tracer initialization fails', () => {
      const error = new Error('tracer initialization failed')
      DatadogTracer.throws(error)

      microProxy.init()

      const subscriber = channelMock.subscribe.firstCall.args[0]
      subscriber({ request: { method: 'POST', url: '/aws/lambda-microvms/runtime/v1/run' } })

      sinon.assert.calledTwice(channelMock.publish)
      sinon.assert.alwaysCalledWithExactly(channelMock.publish, config)
      sinon.assert.notCalled(storeConfig)
      sinon.assert.calledOnceWithExactly(log.error, 'Error initializing tracer', error)
    })

    it('should not store tracer metadata when tracing is disabled', () => {
      config.DD_TRACE_ENABLED = false
      microProxy.init()

      const subscriber = channelMock.subscribe.firstCall.args[0]
      subscriber({ request: { method: 'POST', url: '/aws/lambda-microvms/runtime/v1/run' } })

      sinon.assert.notCalled(storeConfig)
      sinon.assert.calledTwice(channelMock.publish)
    })

    it('should preload process-discovery at registration and store metadata only on /run', () => {
      microProxy.init()

      sinon.assert.calledOnceWithExactly(libdatadogExtras.maybeLoad, 'process-discovery')
      sinon.assert.notCalled(storeConfig)

      const subscriber = channelMock.subscribe.firstCall.args[0]
      subscriber({ request: { method: 'POST', url: '/aws/lambda-microvms/runtime/v1/run' } })

      sinon.assert.calledOnceWithExactly(storeConfig, config)
    })

    it('should load the tracer metadata module during init, before /run', () => {
      const repoRoot = path.resolve(__dirname, '../../..')
      const metadataPath = require.resolve('../src/tracer_metadata')
      const script = `
        const isLoaded = () => require.cache[${JSON.stringify(metadataPath)}] !== undefined
        const tracer = require(${JSON.stringify(repoRoot)})
        const beforeInit = isLoaded()
        tracer.init()
        process.stdout.write(JSON.stringify({ beforeInit, afterInit: isLoaded() }), () => process.exit(0))
      `
      const inherited = Object.fromEntries(Object.entries(process.env)
        .filter(([name]) => !/^(DD_|_DD_|OTEL_)/.test(name)))
      const result = spawnSync(process.execPath, ['--eval', script], {
        encoding: 'utf8',
        timeout: 10_000,
        env: { ...inherited, AWS_LAMBDA_MICROVM_IMAGE_ARN: 'arn:aws:lambda:us-east-1:123456789012:microvm-image:test' },
      })

      assert.strictEqual(result.status, 0, result.stderr)
      assert.deepStrictEqual(JSON.parse(result.stdout), { beforeInit: false, afterInit: true })
    })

    it('should not preload process-discovery when tracing is disabled', () => {
      config.DD_TRACE_ENABLED = false
      microProxy.init()

      sinon.assert.notCalled(libdatadogExtras.maybeLoad)
    })

    it('should keep the /run identity refresh when libdatadog-extras is not installed', () => {
      buildProxy(false, null).init()

      sinon.assert.notCalled(log.error)

      const subscriber = channelMock.subscribe.firstCall.args[0]
      subscriber({ request: { method: 'POST', url: '/aws/lambda-microvms/runtime/v1/run' } })

      sinon.assert.calledTwice(channelMock.publish)
      sinon.assert.alwaysCalledWithExactly(channelMock.publish, config)
      sinon.assert.calledOnceWithExactly(storeConfig, config)
    })

    it('should publish datadog:identity:update with the tracer config on POST .../run', () => {
      microProxy.init()

      const subscriber = channelMock.subscribe.firstCall.args[0]
      sinon.assert.notCalled(channelMock.publish)

      subscriber({ request: { method: 'POST', url: '/aws/lambda-microvms/runtime/v1/run' } })

      sinon.assert.calledWith(diagnosticsChannelMock.channel, 'datadog:identity:update')
      sinon.assert.calledWith(diagnosticsChannelMock.channel, 'datadog:identity:refresh')
      sinon.assert.calledTwice(channelMock.publish)
      sinon.assert.alwaysCalledWithExactly(channelMock.publish, config)
    })

    for (const state of ['enabled', 'disabled', 'failed']) {
      it(`should reseed IDs before publishing identity updates when tracing is ${state}`, () => {
        const before = id().toString()
        if (state === 'disabled') config.DD_TRACE_ENABLED = false
        if (state === 'failed') DatadogTracer.throws(new Error('tracer initialization failed'))
        microProxy.init()

        channelMock.publish.callsFake(() => {
          assert.notStrictEqual(id().toString(), before)
        })
        const subscriber = channelMock.subscribe.firstCall.args[0]
        subscriber({ request: { method: 'POST', url: '/aws/lambda-microvms/runtime/v1/run' } })

        sinon.assert.calledTwice(channelMock.publish)
        sinon.assert.calledTwice(randomFillSync)
      })
    }

    it('should update identity, store metadata, and then refresh consumers', () => {
      // Core identity producers (id/config/remote_config) must finish reseeding before
      // identity:refresh notifies downstream cache-holders
      // (dogstatsd, otel metrics, debugger); otherwise those subsystems would refresh from the
      // pre-reseed identity.
      storeConfig.returns(undefined)
      microProxy.init()

      const subscriber = channelMock.subscribe.firstCall.args[0]
      subscriber({ request: { method: 'POST', url: '/aws/lambda-microvms/runtime/v1/run' } })

      const channelNames = diagnosticsChannelMock.channel.getCalls().map(call => call.args[0])
      const updateIndex = channelNames.indexOf('datadog:identity:update')
      const refreshIndex = channelNames.indexOf('datadog:identity:refresh')

      assert.notStrictEqual(updateIndex, -1)
      assert.notStrictEqual(refreshIndex, -1)

      const updateCall = diagnosticsChannelMock.channel.getCall(updateIndex)
      const refreshCall = diagnosticsChannelMock.channel.getCall(refreshIndex)
      assert.ok(updateCall.callId < storeConfig.firstCall.callId)
      assert.ok(storeConfig.firstCall.callId < refreshCall.callId)
      sinon.assert.calledOnceWithExactly(log.warn, 'Could not store tracer configuration for service discovery')
    })

    it('should NOT fire refreshIdentity on GET /aws/lambda-microvms/runtime/v1/run', () => {
      microProxy.init()

      const subscriber = channelMock.subscribe.firstCall.args[0]
      subscriber({ request: { method: 'GET', url: '/aws/lambda-microvms/runtime/v1/run' } })

      sinon.assert.notCalled(channelMock.publish)
    })

    it('should NOT fire refreshIdentity on POST /other', () => {
      microProxy.init()

      const subscriber = channelMock.subscribe.firstCall.args[0]
      subscriber({ request: { method: 'POST', url: '/other' } })

      sinon.assert.notCalled(channelMock.publish)
    })

    it('should log an error at registration when Node bundles its own OpenSSL', () => {
      buildProxy(true).init()

      sinon.assert.calledOnce(log.error)
      assert.match(log.error.firstCall.args[0], /bundles its own OpenSSL/)
    })

    it('should not log an error when Node links a shared OpenSSL', () => {
      microProxy.init()

      sinon.assert.notCalled(log.error)
    })

    it('should drain a full UUID batch before publishing datadog:identity:update', () => {
      microProxy.init()

      const subscriber = channelMock.subscribe.firstCall.args[0]
      sinon.assert.notCalled(uuidStub)

      subscriber({ request: { method: 'POST', url: '/aws/lambda-microvms/runtime/v1/run' } })

      // a full batch, so the pool's cursor wraps and refills wherever the snapshot froze it
      sinon.assert.callCount(uuidStub, 128)

      const updateIndex = diagnosticsChannelMock.channel.getCalls()
        .findIndex(call => call.args[0] === 'datadog:identity:update')
      const updateCall = diagnosticsChannelMock.channel.getCall(updateIndex)

      assert.ok(uuidStub.lastCall.callId < updateCall.callId)
    })

    it('should not drain the UUID pool when the request is not the run hook', () => {
      id()
      microProxy.init()

      const subscriber = channelMock.subscribe.firstCall.args[0]
      subscriber({ request: { method: 'GET', url: '/aws/lambda-microvms/runtime/v1/run' } })
      subscriber({ request: { method: 'POST', url: '/other' } })

      sinon.assert.notCalled(uuidStub)
      id()
      sinon.assert.calledOnce(randomFillSync)
    })

    it('should unsubscribe HTTP channel after first fire', () => {
      microProxy.init()

      const subscriber = channelMock.subscribe.firstCall.args[0]
      subscriber({ request: { method: 'POST', url: '/aws/lambda-microvms/runtime/v1/run' } })

      sinon.assert.calledOnceWithExactly(channelMock.unsubscribe, subscriber)
    })

    describe('AgentCore Runtime identity reset', () => {
      let agentCoreProxy

      beforeEach(() => {
        agentCoreProxy = buildProxy(false, libdatadogExtras, {
          IS_AWS_LAMBDA_MICROVM: false,
          IS_AWS_AGENTCORE_RUNTIME: true,
        })
      })

      it('should register the AgentCore hook on HTTP requests and upgrades when env var is set', () => {
        agentCoreProxy.init()

        sinon.assert.calledWith(diagnosticsChannelMock.channel, 'http.server.request.start')
        sinon.assert.neverCalledWith(diagnosticsChannelMock.channel, 'datadog:http:server:upgrade:start')
        sinon.assert.calledOnce(channelMock.subscribe)
        assert.notStrictEqual(httpServerProto.emit, httpEmit)
        assert.notStrictEqual(httpsServerProto.emit, httpsEmit)
      })

      it('should not register a hook when AgentCore is not detected', () => {
        const otherProxy = buildProxy(false, libdatadogExtras, {
          IS_AWS_LAMBDA_MICROVM: false,
          IS_AWS_AGENTCORE_RUNTIME: false,
        })

        otherProxy.init()

        sinon.assert.notCalled(channelMock.subscribe)
        assert.strictEqual(httpServerProto.emit, httpEmit)
        assert.strictEqual(httpsServerProto.emit, httpsEmit)
      })

      it('should ignore /ping health checks before the first non-ping request or upgrade', () => {
        agentCoreProxy.init()

        const subscriber = channelMock.subscribe.firstCall.args[0]
        subscriber({ request: { method: 'GET', url: '/ping' } })
        httpServerProto.emit('upgrade', { method: 'GET', url: '/ping' }, {}, Buffer.alloc(0))

        sinon.assert.notCalled(channelMock.publish)
        sinon.assert.notCalled(channelMock.unsubscribe)
        sinon.assert.calledOnce(httpEmit)
        sinon.assert.notCalled(uuidStub)
        sinon.assert.notCalled(storeConfig)
      })

      for (const [method, url] of [['POST', '/invocations'], ['POST', '/']]) {
        it(`should reset identity on the first non-ping request (${method} ${url})`, () => {
          const before = id().toString()
          agentCoreProxy.init()

          const subscriber = channelMock.subscribe.firstCall.args[0]
          subscriber({ request: { method: 'GET', url: '/ping' } })

          channelMock.publish.callsFake(() => {
            assert.notStrictEqual(id().toString(), before)
          })
          subscriber({ request: { method, url } })

          sinon.assert.calledOnceWithExactly(channelMock.unsubscribe, subscriber)
          assert.strictEqual(httpServerProto.emit, httpEmit)
          assert.strictEqual(httpsServerProto.emit, httpsEmit)
          sinon.assert.calledTwice(channelMock.publish)
          sinon.assert.alwaysCalledWithExactly(channelMock.publish, config)
          sinon.assert.callCount(uuidStub, 128)
          sinon.assert.calledTwice(randomFillSync)
          sinon.assert.calledOnceWithExactly(storeConfig, config)
        })
      }

      for (const name of ['HTTP', 'HTTPS']) {
        it(`should reset identity before the first non-ping ${name} WebSocket upgrade`, () => {
          const proto = name === 'HTTP' ? httpServerProto : httpsServerProto
          const originalEmit = name === 'HTTP' ? httpEmit : httpsEmit
          const result = name === 'HTTP' ? 'http-emit-result' : 'https-emit-result'
          const before = id().toString()
          agentCoreProxy.init()

          const wrappedEmit = proto.emit
          const subscriber = channelMock.subscribe.firstCall.args[0]
          const server = { name }
          const pingRequest = { method: 'GET', url: '/ping' }
          const request = { method: 'GET', url: '/ws' }
          const socket = {}
          const head = Buffer.alloc(0)

          const pingResult = wrappedEmit.call(server, 'upgrade', pingRequest, socket, head)

          assert.strictEqual(pingResult, result)
          sinon.assert.calledOnceWithExactly(originalEmit, 'upgrade', pingRequest, socket, head)
          assert.strictEqual(proto.emit, wrappedEmit)
          sinon.assert.notCalled(channelMock.publish)

          originalEmit.resetHistory()
          originalEmit.callsFake(() => {
            assert.notStrictEqual(id().toString(), before)
            return result
          })
          channelMock.publish.callsFake(() => {
            assert.notStrictEqual(id().toString(), before)
          })

          const emitResult = wrappedEmit.call(server, 'upgrade', request, socket, head)

          assert.strictEqual(emitResult, result)
          sinon.assert.calledOnceWithExactly(originalEmit, 'upgrade', request, socket, head)
          sinon.assert.calledOn(originalEmit, server)
          sinon.assert.calledOnceWithExactly(channelMock.unsubscribe, subscriber)
          assert.strictEqual(proto.emit, originalEmit)
          sinon.assert.calledTwice(channelMock.publish)
          sinon.assert.alwaysCalledWithExactly(channelMock.publish, config)
          sinon.assert.callCount(uuidStub, 128)
          sinon.assert.calledTwice(randomFillSync)
          sinon.assert.calledOnceWithExactly(storeConfig, config)
        })
      }

      it('should not reset a second time when an upgrade arrives after the hook ran', () => {
        agentCoreProxy.init()

        const wrappedEmit = httpServerProto.emit
        const subscriber = channelMock.subscribe.firstCall.args[0]

        subscriber({ request: { method: 'POST', url: '/invocations' } })
        wrappedEmit.call({}, 'upgrade', { method: 'GET', url: '/ws' }, {}, Buffer.alloc(0))

        sinon.assert.calledTwice(channelMock.publish)
        sinon.assert.callCount(uuidStub, 128)
        sinon.assert.calledOnceWithExactly(storeConfig, config)
      })
    })
  })

  describe('MicroVM identity refresh (real modules)', () => {
    let RealConfig
    let RealRemoteConfig
    let udp4Send
    let MicroVmProxy
    let microProxy
    let capturedConfig
    let storedRuntimeId
    let storeConfig
    let server

    beforeEach(async () => {
      // Real (not proxied) config/remote_config/dogstatsd modules, so this test proves the
      // actual production wiring — not that mocks were called correctly.
      const loadConfig = proxyquire.noPreserveCache()
      RealConfig = loadConfig('../src/config', {})
      const loadRemoteConfig = proxyquire.noPreserveCache()
      RealRemoteConfig = loadRemoteConfig('../src/remote_config', {})

      udp4Send = sinon.spy()
      const udp4 = { send: udp4Send, on: sinon.stub(), unref: sinon.stub() }
      udp4.on.returns(udp4)
      udp4.unref.returns(udp4)
      const dgram = { createSocket: sinon.stub().returns(udp4) }
      const dns = { lookup: sinon.stub().callsFake((hostname, callback) => callback(null, hostname, 4)) }
      const loadCustomMetrics = proxyquire.noPreserveCache()
      const RealCustomMetrics = loadCustomMetrics('../src/dogstatsd', { dgram }).CustomMetrics

      storeConfig = sinon.stub().callsFake(metadataConfig => {
        storedRuntimeId = metadataConfig.resource.DD_TAGS['runtime-id']
        return {}
      })

      capturedConfig = null
      const CapturingConfig = (...args) => {
        capturedConfig = RealConfig(...args)
        capturedConfig.lookup = dns.lookup
        capturedConfig.runtimeMetrics.DD_RUNTIME_METRICS_RUNTIME_ID_ENABLED = true
        // Force the UDP send path so this test can observe the outgoing packet directly,
        // instead of going through the HTTP-proxy-to-agent path config.agent.DD_TRACE_AGENT_URL otherwise selects.
        capturedConfig.agent.DD_TRACE_AGENT_URL = undefined
        return capturedConfig
      }

      MicroVmProxy = proxyquire('../src/proxy', {
        './tracer': DatadogTracer,
        './noop/proxy': NoopProxy,
        './config': CapturingConfig,
        './plugin_manager': PluginManager,
        './runtime_metrics': runtimeMetrics,
        './log': log,
        './profiler': profiler,
        './tracer_metadata': storeConfig,
        './aiguard': aiguard,
        './serverless': {
          IS_AWS_LAMBDA_MICROVM: true,
          IS_SERVERLESS: true,
        },
        './appsec': appsec,
        './appsec/iast': iast,
        './telemetry': telemetry,
        './remote_config': RemoteConfig,
        './aiguard/sdk': AIGuardSdk,
        './appsec/sdk': AppsecSdk,
        './dogstatsd': { CustomMetrics: RealCustomMetrics },
        './noop/dogstatsd': NoopDogStatsDClient,
        './flare': flare,
        './openfeature': openfeature,
        './openfeature/flagging_provider': OpenFeatureProvider,
        // dc-polyfill intentionally NOT mocked — this test exercises the real shared channel.
      })

      microProxy = new MicroVmProxy()

      server = http.createServer((request, response) => {
        assert.strictEqual(request.method, 'POST')
        assert.strictEqual(request.url, '/aws/lambda-microvms/runtime/v1/run')
        response.end()
      })
      server.listen(0)
      await once(server, 'listening')
    })

    afterEach(async () => {
      const closed = once(server, 'close')
      server.close()
      await closed
    })

    it('refreshes config, remote config, and dogstatsd tags together on a real /run request', async () => {
      microProxy.init()

      // Constructed independently from the same real remote_config module proxy.js uses
      // internally — refreshClientId() mutates module-scoped state shared by every instance.
      const rc = new RealRemoteConfig(capturedConfig)
      const originalRuntimeId = capturedConfig.resource.DD_TAGS['runtime-id']
      const originalClientId = rc.state.client.id

      const customMetrics = microProxy.dogstatsd

      await triggerMicroVmRun(server)

      assert.notStrictEqual(capturedConfig.resource.DD_TAGS['runtime-id'], originalRuntimeId)
      assert.notStrictEqual(rc.state.client.id, originalClientId)

      customMetrics.gauge('test.metric', 1)
      customMetrics.flush()

      sinon.assert.called(udp4Send)
      const payload = udp4Send.firstCall.args[0].toString()
      assert.ok(
        payload.includes(`runtime-id:${capturedConfig.resource.DD_TAGS['runtime-id']}`),
        `expected refreshed runtime-id in payload, got: ${payload}`
      )
    })

    it('stores process metadata once with the refreshed /run identity', async () => {
      microProxy.init()

      const originalRuntimeId = capturedConfig.resource.DD_TAGS['runtime-id']
      sinon.assert.notCalled(storeConfig)

      await triggerMicroVmRun(server)
      await triggerMicroVmRun(server)

      sinon.assert.calledOnceWithExactly(storeConfig, capturedConfig)
      assert.notStrictEqual(storedRuntimeId, originalRuntimeId)
      assert.strictEqual(storedRuntimeId, capturedConfig.resource.DD_TAGS['runtime-id'])
    })
  })

  describe('AgentCore identity refresh over WebSocket upgrade (real modules)', () => {
    for (const [scenario, env] of [
      ['with HTTP instrumentation enabled', {}],
      ['with HTTP instrumentation disabled', { DD_TRACE_DISABLED_INSTRUMENTATIONS: 'http' }],
    ]) {
      it(`refreshes identity before the upgrade listener handles a real handshake (${scenario})`, () => {
        const repoRoot = path.resolve(__dirname, '../../..')
        const script = `
          const dc = require('dc-polyfill')
          const events = []
          dc.channel('datadog:identity:update').subscribe(() => events.push('update'))
          dc.channel('datadog:identity:refresh').subscribe(() => events.push('refresh'))

          const tracer = require(${JSON.stringify(repoRoot)})
          tracer.init({ service: 'test' })

          const http = require('node:http')
          const net = require('node:net')
          let upgradeEvents

          const server = http.createServer((req, res) => res.end('ok'))
          server.on('upgrade', (req, socket) => {
            upgradeEvents = events.slice()
            socket.end('HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\n\\r\\n')
          })
          server.listen(0, '127.0.0.1', () => {
            const { port } = server.address()
            http.get({ host: '127.0.0.1', port, path: '/ping' }, (res) => {
              res.resume()
              res.on('end', () => {
                const afterPing = events.slice()
                const socket = net.connect(port, '127.0.0.1', () => {
                  socket.write(
                    'GET /ws HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\n' +
                    'Sec-WebSocket-Version: 13\\r\\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\n\\r\\n'
                  )
                })
                socket.resume()
                socket.on('close', () => {
                  process.stdout.write(JSON.stringify({ afterPing, upgradeEvents }), () => process.exit(0))
                })
              })
            })
          })
        `
        const inherited = Object.fromEntries(Object.entries(process.env)
          .filter(([name]) => !/^(DD_|_DD_|OTEL_)/.test(name)))
        delete inherited.AWS_LAMBDA_MICROVM_IMAGE_ARN
        const result = spawnSync(process.execPath, ['--eval', script], {
          encoding: 'utf8',
          timeout: 15_000,
          env: {
            ...inherited,
            AGENTCORE_RUNTIME_URL: 'http://127.0.0.1:8080',
            DD_TRACE_STARTUP_LOGS: 'false',
            DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
            DD_REMOTE_CONFIGURATION_ENABLED: 'false',
            ...env,
          },
        })

        assert.strictEqual(result.status, 0, result.stderr)
        assert.deepStrictEqual(JSON.parse(result.stdout), {
          afterPing: [],
          upgradeEvents: ['update', 'refresh'],
        })
      })
    }
  })
})

/**
 * @param {import('node:http').Server} server
 */
async function triggerMicroVmRun (server) {
  await legacyStorage.run({ noop: true }, async () => {
    const { address, port } = server.address()
    const request = http.request({
      hostname: address === '::' ? '::1' : address,
      method: 'POST',
      path: '/aws/lambda-microvms/runtime/v1/run',
      port,
    })
    const responsePromise = once(request, 'response')
    request.end()

    const [response] = await responsePromise
    const end = once(response, 'end')
    response.resume()
    await end
  })
}

// Helper function to create APM_TRACING batch transaction objects. Accepts a flat
// { KEY: value } map and mirrors the wire shape RC actually delivers: { config: { KEY: value, ... } }
function createApmTracingTransaction (configId, sdkConfig, action = 'apply') {
  const item = {
    id: configId,
    file: { sdk_config: { config: sdkConfig } },
    path: `datadog/1/APM_TRACING/${configId}`,
  }

  return {
    toUnapply: action === 'unapply' ? [item] : [],
    toApply: action === 'apply' ? [item] : [],
    toModify: action === 'modify' ? [item] : [],
    ack: sinon.spy(),
    error: sinon.spy(),
  }
}
