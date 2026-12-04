'use strict'

const { isMainThread } = require('node:worker_threads')
const { channel } = require('dc-polyfill')
const uuid = require('../../../vendor/dist/crypto-randomuuid')
const shimmer = require('../../datadog-shimmer')
const NoopProxy = require('./noop/proxy')
const DatadogTracer = require('./tracer')
const { DataStreamsCheckpointer } = require('./datastreams')
const getConfig = require('./config')
const { reseed } = require('./id')
const runtimeMetrics = require('./runtime_metrics')
const log = require('./log')
const { setStartupLogConfig, setStartupLogPluginManager, startupLog } = require('./startup-log')
const telemetry = require('./telemetry')
const nomenclature = require('./service-naming')
const PluginManager = require('./plugin_manager')
const NoopDogStatsDClient = require('./noop/dogstatsd')
const {
  IS_AWS_LAMBDA_MICROVM,
  IS_SERVERLESS,
  NODE_BUNDLES_OPENSSL,
  initializeServerlessTelemetry,
  supportsServerlessTelemetryRetention,
} = require('./serverless')
const { flushServerlessTelemetry, registerTelemetryFlusher } = require('./flush')
const processTags = require('./process-tags')
const {
  setBaggageItem,
  getBaggageItem,
  getAllBaggageItems,
  removeBaggageItem,
  removeAllBaggageItems,
} = require('./baggage')

const OPENFEATURE_STATE_NOOP = 0
const OPENFEATURE_STATE_LAZY = 1
const OPENFEATURE_STATE_ACTIVE = 2

// In an AWS Lambda MicroVM the platform snapshots the process after POST /ready and resumes every
// clone with POST /run, so the tracer starts on /run: a running tracer would be copied into every clone.
const START_STATE_DEFERRED = 0
const START_STATE_STARTED = 1

const MICROVM_RUN_PATH = '/aws/lambda-microvms/runtime/v1/run'
// Worker threads never see the /run request, which reaches the main thread's server.
const MICROVM_RUN_RELAY = 'dd-trace:aws-lambda-microvm:run'

// Set by NoopProxy and replaced when the tracer starts. While the start is deferred they forward,
// so a reference the application takes at boot reaches the started object after /run.
const FORWARDED_PROPERTIES = ['aiguard', 'appsec', 'dataStreamsCheckpointer', 'dogstatsd', 'llmobs', 'openfeature']

const configUpdateChannel = channel('datadog:config:update')

const profiler = require('./profiler')

let dynamicInstrumentation

function getDynamicInstrumentation () {
  dynamicInstrumentation ??= require('./debugger')
  return dynamicInstrumentation
}

const UUID_POOL_SIZE = 128

const BUNDLED_OPENSSL_WARNING = 'This Node.js build bundles its own OpenSSL, so its random number ' +
  'generator is not reseeded when a MicroVM clone resumes and trace IDs may repeat across clones. ' +
  'Install Node.js from the Amazon Linux 2023 repositories (for example `dnf install nodejs22`) so it ' +
  'links the base image\'s snapsafe OpenSSL.'

class LazyModule {
  constructor (provider) {
    this.provider = provider
  }

  /**
   * @param {import('./config/config-base')} config - Tracer configuration
   * @param {...unknown} args - Extra arguments forwarded to the lazily loaded module
   */
  enable (config, ...args) {
    this.module = this.provider()
    this.module.enable(config, ...args)
  }

  disable () {
    this.module?.disable()
  }
}

function lazyProxy (...args) {
  if (IS_SERVERLESS === false) {
    defineEagerly(...args)
  } else {
    defineLazily(...args)
  }
}

function defineEagerly (obj, property, getClass, ...args) {
  const RealClass = getClass()

  obj[property] = new RealClass(...args)
}

function defineLazily (obj, property, getClass, ...args) {
  Reflect.defineProperty(obj, property, {
    get () {
      const RealClass = getClass()
      const value = new RealClass(...args)

      Reflect.defineProperty(obj, property, { value, configurable: true, enumerable: true })

      return value
    },
    configurable: true,
    enumerable: true,
  })
}

class Tracer extends NoopProxy {
  #aiguardConfigurationErrorLogged = false
  #openfeatureState = OPENFEATURE_STATE_NOOP

  /** @type {boolean} */
  #configPublished = false

  /** @type {boolean} */
  #iastUnavailable = false

  #startState = START_STATE_STARTED

  /** @type {import('../../../index').TracerOptions | undefined} */
  #deferredOptions

  /** @type {Set<string>} */
  #forwardedBeforeStart = new Set()

  /** @type {import('../../../index').Scope | undefined} */
  #deferredScope

  constructor () {
    super()

    this._initialized = false
    this._nomenclature = nomenclature
    this._pluginManager = new PluginManager(this)
    this.dogstatsd = new NoopDogStatsDClient()
    this._tracingInitialized = false
    // Logs and metrics can need retention even when tracing is disabled.
    if (supportsServerlessTelemetryRetention()) {
      this._serverlessTelemetry = {
        flushAll: (done, options) => {
          if (typeof this._tracer?.flushAll === 'function') this._tracer.flushAll(done, options)
          else flushServerlessTelemetry(done, options)
        },
      }
    }
    this._flare = new LazyModule(() => require('./flare'))
    this.setBaggageItem = setBaggageItem
    this.getBaggageItem = getBaggageItem
    this.getAllBaggageItems = getAllBaggageItems
    this.removeBaggageItem = removeBaggageItem
    this.removeAllBaggageItems = removeAllBaggageItems

    // these requires must work with esm bundler
    this._modules = {
      appsec: new LazyModule(() => require('./appsec')),
      aiguard: new LazyModule(() => require('./aiguard')),
      iast: new LazyModule(() => require('./appsec/iast')),
      llmobs: new LazyModule(() => require('./llmobs')),
      openfeature: new LazyModule(() => require('./openfeature')),
      rewriter: new LazyModule(() => require('./appsec/iast/taint-tracking/rewriter')),
    }

    if (IS_AWS_LAMBDA_MICROVM) {
      this.#deferStartUntilRun()
    }
  }

  /**
   * @override
   */
  init (options) {
    if (this._initialized) return this

    this._initialized = true

    if (this.#startState === START_STATE_DEFERRED) {
      this.#deferredOptions = options
      this.#prepareMicroVmSnapshot()
      return this
    }

    return this.#start(options)
  }

  /**
   * @param {import('../../../index').TracerOptions} [options]
   */
  #start (options) {
    try {
      const config = getConfig(options) // TODO: support dynamic code config

      // Add config dependent process tags
      processTags.initialize(config)

      // Configure propagation hash manager for process tags + container tags
      const propagationHash = require('./propagation-hash')
      propagationHash.configure(config)

      if (config.DD_CRASHTRACKING_ENABLED) {
        try {
          require('./crashtracking').start(config)
        } catch (e) {
          log.warn('Crashtracking is not available in this environment', e)
        }
      }

      if (config.DD_HEAP_SNAPSHOT_COUNT > 0) {
        require('./heap_snapshots').start(config)
      }

      const telemetryLogOptions = config.isCiVisibility && config.telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED
        ? require('./ci-visibility/telemetry-logs')
        : undefined
      telemetry.start(config, this._pluginManager, telemetryLogOptions)

      if (config.dogstatsd && !config.DD_AGENTLESS_ENABLED) {
        // Custom Metrics
        lazyProxy(this, 'dogstatsd', () => require('./dogstatsd').CustomMetrics, config)
      }

      if (config.DD_TRACE_SPAN_LEAK_DEBUG > 0) {
        const spanleak = require('./spanleak')
        if (config.DD_TRACE_SPAN_LEAK_DEBUG === spanleak.MODES.LOG) {
          spanleak.enableLogging()
        } else if (config.DD_TRACE_SPAN_LEAK_DEBUG === spanleak.MODES.GC_AND_LOG) {
          spanleak.enableGarbageCollection()
        }
        spanleak.startScrubber()
      }

      if (config.remoteConfig.DD_REMOTE_CONFIGURATION_ENABLED && !config.isCiVisibility) {
        const RemoteConfig = require('./remote_config')
        const rc = new RemoteConfig(config)

        const tracingRemoteConfig = require('./config/remote_config')
        tracingRemoteConfig.enable(rc, config, () => {
          this.#updateTracing(config)
          this.#updateDebugger(config, rc)
        })

        // Subscribe even when profiling is off so RC can enable it.
        require('./profiling/remote-config').enable(rc, config, profiler.getRunningProfileTypes)

        rc.setProductHandler('AGENT_CONFIG', (action, conf) => {
          if (!conf?.name?.startsWith('flare-log-level.')) return

          if (action === 'unapply') {
            this._flare.disable()
          } else if (conf.config?.log_level) {
            this._flare.enable(config)
            this._flare.module.prepare(conf.config.log_level)
          }
        })

        rc.setProductHandler('AGENT_TASK', (action, conf) => {
          if (action === 'unapply' || !conf || conf.task_type !== 'tracer_flare' || !conf.args) return

          this._flare.enable(config)
          this._flare.module.send(conf.args)
        })

        if (this._modules.appsec) {
          const appsecRemoteConfig = require('./appsec/remote_config')
          appsecRemoteConfig.enable(rc, config, this._modules.appsec)
        }

        if (config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED) {
          getDynamicInstrumentation().start(config, rc)
        }

        const openfeatureRemoteConfig = require('./openfeature/remote_config')
        const subscribeOpenfeatureToRemoteConfig = config.featureFlags.DD_FEATURE_FLAGS_ENABLED &&
          config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE === 'remote_config'
        openfeatureRemoteConfig.enable(rc, () => this.openfeature, subscribeOpenfeatureToRemoteConfig)
      }

      configUpdateChannel.publish(config)
      this.#configPublished = true

      // Experimental: mirror the active trace ID, span ID and endpoint into
      // an OTEP-4947 thread-local context record an out-of-process eBPF
      // reader can consume. On by default when appsec is enabled.
      if (config.DD_TRACE_OTEL_CTX_ENABLED) {
        try {
          require('./otel-thread-ctx').start()
        } catch (e) {
          log.error('Error starting OTEP-4947 thread context writer', e)
        }
      }

      // OTel logs/metrics pipelines must be initialized BEFORE runtimeMetrics.start so that
      // when the OTLP runtime metrics module calls metrics.getMeterProvider(), it gets the
      // real provider, otherwise instruments register on the noop provider and never export.
      let logs
      let metrics
      if (config.DD_LOGS_OTEL_ENABLED) {
        const { initializeOpenTelemetryLogs } = require('./opentelemetry/logs')
        logs = initializeOpenTelemetryLogs(config)
      }

      if (config.DD_METRICS_OTEL_ENABLED) {
        const { initializeOpenTelemetryMetrics } = require('./opentelemetry/metrics')
        metrics = initializeOpenTelemetryMetrics(config)
      }

      if (config.runtimeMetrics.enabled) {
        runtimeMetrics.start(config)
        // Agent trace response metrics are recorded asynchronously, so drain
        // runtime metrics after the trace export has completed.
        registerTelemetryFlusher(done => runtimeMetrics.flush(done), { afterTrace: true })
      }

      const tracing = this.#updateTracing(config)
      setStartupLogConfig(config, { ...tracing, logs, metrics })
      setStartupLogPluginManager(this._pluginManager)
      startupLog()

      if (config.iast.DD_IAST_ENABLED && !this.#iastUnavailable) {
        this._modules.rewriter.enable(config)
      }

      if (config.isCiVisibility &&
        config.DD_TRACE_ENABLED &&
        config.testOptimization.DD_CIVISIBILITY_MANUAL_API_ENABLED) {
        const TestApiManualPlugin = require('./ci-visibility/test-api-manual/test-api-manual-plugin')
        this._testApiManualPlugin = new TestApiManualPlugin(this)
        // `shouldGetEnvironmentData` is passed as false so that we only lazily calculate it
        // This is the only place where we need to do this because the rest of the plugins
        // are lazily configured when the library is imported.
        this._testApiManualPlugin.configure({ ...config, enabled: true }, false)
      }
      if (config.DD_AGENTLESS_LOG_SUBMISSION_ENABLED) {
        if (config.DD_API_KEY) {
          const LogSubmissionPlugin = require('./log-submission/log-submission-plugin')
          const automaticLogPlugin = new LogSubmissionPlugin(this, config)
          automaticLogPlugin.configure({ ...config, enabled: true })
        } else {
          log.warn(
            // eslint-disable-next-line @stylistic/max-len
            'DD_AGENTLESS_LOG_SUBMISSION_ENABLED is set, but DD_API_KEY is undefined, so no automatic log submission will be performed.'
          )
        }
      }

      if (config.isCiVisibility && config.testOptimization.DD_TEST_FAILED_TEST_REPLAY_ENABLED) {
        const getDynamicInstrumentationClient = require('./ci-visibility/dynamic-instrumentation')
        // We instantiate the client but do not start the Worker here. The worker is started lazily
        getDynamicInstrumentationClient(config)
      }
    } catch (e) {
      log.error('Error initializing tracer', e)
      // TODO: Should we stop everything started so far?
    }

    return this
  }

  /**
   * Keeps the instrumentation that `require('dd-trace')` installed and defers everything `init()`
   * starts (configuration, runtime ID, exporters, timers, products) until the MicroVM /run hook,
   * which Node publishes from its HTTP parser for every `node:http` server before dispatching it.
   */
  #deferStartUntilRun () {
    this.#startState = START_STATE_DEFERRED
    // Disabled until the tracer starts: it reads `dsmEnabled` from an empty configuration.
    this.dataStreamsCheckpointer = new DataStreamsCheckpointer({ _config: {} })
    for (const property of FORWARDED_PROPERTIES) {
      this[property] = this.#forward(property, this[property])
    }

    if (isMainThread) {
      const requestStart = channel('http.server.request.start')
      const onRequest = ({ request }) => {
        if (request.method !== 'POST' || request.url !== MICROVM_RUN_PATH) return
        requestStart.unsubscribe(onRequest)
        this.#run()
      }
      requestStart.subscribe(onRequest)
    } else {
      const relay = new BroadcastChannel(MICROVM_RUN_RELAY)
      relay.unref?.()
      relay.addEventListener('message', event => {
        if (!(event instanceof MessageEvent) || event.data !== true) return
        relay.close()
        this.#run()
      })
      // Asks a main thread that already started, for a worker created after /run.
      relay.postMessage(false)
    }
  }

  /**
   * The one transition from DEFERRED to STARTED.
   */
  #run () {
    if (this.#startState === START_STATE_STARTED) return
    this.#startState = START_STATE_STARTED

    // A throw here would escape a diagnostics_channel subscriber as an uncaught exception.
    try {
      // The ID batch and Node's UUID pool can hold entropy drawn before the snapshot.
      drainUuidPool()
      reseed()
      if (this._initialized) {
        this.#start(this.#deferredOptions)
        // An OpenFeature SDK given `tracer.openfeature` at boot holds the forwarder, so create the
        // provider now and let it fetch its configuration before the first evaluation.
        if (this.#forwardedBeforeStart.has('openfeature')) Reflect.get(this, 'openfeature')
      }
      if (isMainThread) {
        const relay = new BroadcastChannel(MICROVM_RUN_RELAY)
        relay.unref?.()
        relay.addEventListener('message', event => {
          if (event instanceof MessageEvent && event.data === false) relay.postMessage(true)
        })
        relay.postMessage(true)
      }
    } catch (error) {
      log.error('Error starting the tracer on MicroVM /run', error)
    }
  }

  #prepareMicroVmSnapshot () {
    // Node reseeds its CSPRNG from the kernel on clone resume only when it links the base image's
    // snapsafe libcrypto; a bundled OpenSSL keeps the snapshot's DRBG state, so the start on /run
    // cannot produce distinct IDs. Logged during the image build, where the Dockerfile can still
    // be fixed — not once per clone.
    if (NODE_BUNDLES_OPENSSL) {
      log.error(BUNDLED_OPENSSL_WARNING)
    }

    // Load code before the image snapshot; the start on /run stores the metadata.
    require('./tracer_metadata')
    try {
      require('@datadog/libdatadog-extras').maybeLoad('process-discovery')
    } catch {
      // Native metadata is optional; the tracer stores none without it.
    }
    log.debug('AWS Lambda MicroVM: the tracer starts on POST %s', MICROVM_RUN_PATH)
  }

  /**
   * @template {object} T
   * @param {string} property
   * @param {T} noop - The object `property` holds until the tracer starts and replaces it.
   * @param {() => T} [resolve]
   * @returns {T}
   */
  #forward (property, noop, resolve = () => this[property]) {
    const forwarder = new Proxy(/** @type {object} */ (noop), {
      get: (target, key) => {
        let current = /** @type {object} */ (resolve())
        if (current === forwarder) {
          current = target
          this.#forwardedBeforeStart.add(property)
        }
        const value = Reflect.get(current, key)
        return typeof value === 'function' ? value.bind(current) : value
      },
    })
    return /** @type {T} */ (forwarder)
  }

  /**
   * `tracer.openfeature` is only reachable through this proxy. SSI itself (auto-injecting
   * the tracer, resolving the vendored provider regardless of the customer's own
   * `node_modules` layout) is unaffected -- that is what this PR fixes. The remaining gap is
   * narrower: there is no `dd-trace-api` handoff for `openfeature` yet (see
   * `packages/datadog-plugin-dd-trace-api`), so an application that calls into the tracer
   * exclusively through the `dd-trace-api` shim -- instead of `require('dd-trace')` -- cannot
   * reach the flagging provider through that shim.
   *
   * @param {import('./config/config-base')} config
   */
  #enableOpenfeature (config) {
    if (this.#openfeatureState !== OPENFEATURE_STATE_NOOP) return
    this.#openfeatureState = OPENFEATURE_STATE_LAZY

    Reflect.defineProperty(this, 'openfeature', {
      get: () => {
        const FlaggingProvider = require('./openfeature/flagging_provider')
        const provider = new FlaggingProvider(this._tracer, config)

        this._modules.openfeature.enable(config)
        Reflect.defineProperty(this, 'openfeature', {
          value: provider,
          configurable: true,
          enumerable: true,
        })
        this.#openfeatureState = OPENFEATURE_STATE_ACTIVE
        return provider
      },
      configurable: true,
      enumerable: true,
    })
  }

  /**
   * @param {import('./config/config-base')} config - Tracer configuration
   * @returns {import('./opentelemetry/startup-config').Pipelines | undefined}
   */
  #updateTracing (config) {
    /** @type {import('./opentelemetry/startup-config').Pipelines | undefined} */
    let startupPipelines
    if (config.DD_TRACE_ENABLED !== false) {
      const aiguardEnabled = config.aiguard.DD_AI_GUARD_ENABLED === true &&
        config.DD_API_KEY !== undefined &&
        config.DD_APP_KEY !== undefined
      if (config.aiguard.DD_AI_GUARD_ENABLED && !aiguardEnabled && !this.#aiguardConfigurationErrorLogged) {
        log.error('AIGuard: missing api and/or app keys, use env DD_API_KEY and DD_APP_KEY')
        this.#aiguardConfigurationErrorLogged = true
      }
      if (config.appsec.DD_APPSEC_ENABLED) {
        this._modules.appsec.enable(config)
      }
      if (config.llmobs.DD_LLMOBS_ENABLED) {
        this._modules.llmobs.enable(config)
      }
      if (!this._tracingInitialized) {
        const prioritySampler = config.apmTracingEnabled === false
          ? require('./standalone').configure(config)
          : undefined
        this._tracer = new DatadogTracer(config, prioritySampler)
        startupPipelines = this._tracer.getStartupConfig()
        this.dataStreamsCheckpointer = this._tracer.dataStreamsCheckpointer
        if (!config.isCiVisibility) {
          lazyProxy(this, 'appsec', () => require('./appsec/sdk'), this._tracer, config)
          lazyProxy(this, 'llmobs', () => require('./llmobs/sdk'), this._tracer, this._modules.llmobs, config,
            () => this.openfeature)
        }

        if (aiguardEnabled) {
          lazyProxy(this, 'aiguard', () => require('./aiguard/sdk'), this._tracer, config)
        }
        this._tracingInitialized = true
      }
      if (aiguardEnabled) {
        this._modules.aiguard.enable(this._tracer, config)
      }
      if (config.iast.DD_IAST_ENABLED && !this.#iastUnavailable) {
        // IAST loads optional native addons that can be missing (e.g. installs without optional
        // dependencies). Disable it for the process lifetime instead of aborting tracer setup.
        try {
          this._modules.iast.enable(config, this._tracer)
        } catch (error) {
          this.#iastUnavailable = true
          log.error('[IAST] Unable to start IAST, it stays disabled', error)
        }
      }
      // This needs to be after the IAST module is enabled
    } else if (this._tracingInitialized) {
      this._modules.appsec.disable()
      this._modules.aiguard.disable()
      this._modules.iast.disable()
      this._modules.llmobs.disable()
    }

    if (config.featureFlags.DD_FEATURE_FLAGS_ENABLED) this.#enableOpenfeature(config)

    if (this._tracingInitialized) {
      this._tracer.configure(config)
      this._pluginManager.configure(config)
      dynamicInstrumentation?.configure(config)
    }

    initializeServerlessTelemetry(this._serverlessTelemetry)
    return startupPipelines
  }

  /**
   * Updates the debugger (Dynamic Instrumentation) state based on remote config changes.
   * Handles starting, stopping, and reconfiguring the debugger dynamically.
   *
   * @param {object} config - The tracer configuration object
   * @param {object} rc - The RemoteConfig instance
   */
  #updateDebugger (config, rc) {
    const shouldBeEnabled = config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED
    if (!shouldBeEnabled && dynamicInstrumentation === undefined) return

    const DynamicInstrumentation = getDynamicInstrumentation()
    const isCurrentlyStarted = DynamicInstrumentation.isStarted()

    if (shouldBeEnabled) {
      if (isCurrentlyStarted) {
        log.debug('[proxy] Reconfiguring Dynamic Instrumentation via remote config')
        DynamicInstrumentation.configure(config)
      } else {
        log.debug('[proxy] Starting Dynamic Instrumentation via remote config')
        DynamicInstrumentation.start(config, rc)
      }
    } else if (isCurrentlyStarted) {
      log.debug('[proxy] Stopping Dynamic Instrumentation via remote config')
      DynamicInstrumentation.stop()
    }
  }

  /**
   * @override
   */
  get profiling () {
    // If profiling is not enabled, runWithLabels still works as a passthrough (just calls fn()).
    const profiling = {
      setCustomLabelKeys (keys) {
        profiler.setCustomLabelKeys(keys)
      },
      runWithLabels (labels, fn) {
        return profiler.runWithLabels(labels, fn)
      },
    }
    Reflect.defineProperty(this, 'profiling', { value: profiling, configurable: true, enumerable: true })
    return profiling
  }

  /**
   * @override
   */
  profilerStarted () {
    if (!this.#configPublished) {
      // injection hardening: this is only ever invoked from tests.
      throw new Error('profilerStarted() must be called after init()')
    }
    return Promise.resolve(profiler.isStarted())
  }

  /**
   * @override
   */
  use () {
    this._pluginManager.configurePlugin(...arguments)
    return this
  }

  /**
   * @override
   */
  wrap (name, options, fn) {
    if (this.#startState === START_STATE_STARTED) return super.wrap(name, options, fn)

    if (!fn) {
      fn = options
      options = {}
    }
    if (typeof fn !== 'function') return fn

    // The noop tracer returns `fn` itself, so a function wrapped at boot would stay untraced.
    const tracer = this
    let wrapped
    return shimmer.wrapFunction(fn, original => function (...args) {
      if (tracer.#startState === START_STATE_DEFERRED) return original.apply(this, args)
      wrapped ??= tracer._tracer.wrap(name, options || {}, original)
      return wrapped.apply(this, args)
    })
  }

  /**
   * @override
   */
  scope () {
    if (this.#startState === START_STATE_STARTED) return super.scope()
    this.#deferredScope ??= this.#forward('scope', super.scope(), () => this._tracer.scope())
    return this.#deferredScope
  }

  /**
   * @override
   */
  get TracerProvider () {
    return require('./opentelemetry/tracer_provider')
  }
}

/**
 * Discards Node's buffered UUID entropy, so the identity subscribers draw from bytes generated
 * after the clone resumed.
 *
 * `crypto.randomUUID()` serves `kBatchSize` (128, see `lib/internal/crypto/random.js`) UUIDs from one
 * process-wide pool and refills it only when its cursor wraps back to 0. A full cycle crosses the
 * cursor exactly once from any starting position, and the position is not observable, so the count
 * has to be the batch size rather than the number of UUIDs we need.
 */
function drainUuidPool () {
  for (let index = 0; index < UUID_POOL_SIZE; index++) {
    uuid()
  }
}

module.exports = Tracer
