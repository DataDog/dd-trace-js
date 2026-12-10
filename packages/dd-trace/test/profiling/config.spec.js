'use strict'

const assert = require('node:assert/strict')
const os = require('node:os')
const { inspect } = require('node:util')

const { describe, it, beforeEach, afterEach } = require('mocha')
const proxyquire = require('proxyquire')
const satisfies = require('semifies')
const sinon = require('sinon')

const { assertObjectContains } = require('../../../../integration-tests/helpers')
require('../setup/core')
const { getConfigFresh } = require('../helpers/config')
const { AgentExporter } = require('../../src/profiling/exporters/agent')
const { FileExporter } = require('../../src/profiling/exporters/file')
const { OtlpProfilesExporter } = require('../../src/profiling/exporters/otlp')
const { getActivation } = require('../../src/profiling/exporters/event_serializer')
const WallProfiler = require('../../src/profiling/profilers/wall')
const SpaceProfiler = require('../../src/profiling/profilers/space')
const EventsProfiler = require('../../src/profiling/profilers/events')
const { isACFActive } = require('../../../datadog-core/src/storage')

const samplingContextsAvailable = process.platform !== 'win32'
const oomMonitoringSupported = process.platform !== 'win32'
const isAtLeast24 = satisfies(process.versions.node, '>=24.0.0')
const isAtLeast26 = satisfies(process.versions.node, '>=26.0.0')
const zstdOrGzip = isAtLeast24 ? 'zstd' : 'gzip'

describe('config', () => {
  let env

  beforeEach(() => {
    env = process.env
    process.env = {}
  })

  afterEach(() => {
    process.env = env
  })

  /**
   * Assembles the profiling runtime from the tracer config the same way
   * {@link import('../../src/profiling/profiler').Profiler#start} does, so the
   * assertions exercise the real derivation functions through their composition.
   *
   * @param {Record<string, unknown>} [tracerOptions]
   * @param {Record<string, unknown>} [configStubs] - Module stubs for the tracer config graph
   *   (e.g. the runtime version that drives Node.js-gated calculated values).
   * @returns {{config: Record<string, unknown>, warnings: string[], errors: string[]}}
   */
  function getProfilerConfig (tracerOptions, configStubs = {}) {
    process.env.DD_PROFILING_ENABLED = '1'

    const tracerConfig = getConfigFresh(tracerOptions, configStubs)

    const loadGitMetadata = proxyquire.noPreserveCache()
    const gitMetadata = loadGitMetadata('../../src/git_metadata', {})
    // Stubs are forwarded to both graphs; proxyquire only applies the keys each module requires
    // (e.g. the runtime version drives the config layer, serverless/azure drive the tag derivation).
    const loadConfig = proxyquire.noPreserveCache()
    const { buildProfilingRuntime } = loadConfig('../../src/profiling/config', {
      '../git_metadata': gitMetadata,
      ...configStubs,
    })

    const { tags, exporters, flushInterval, profilers, uploadCompression, systemInfoReport } =
      buildProfilingRuntime(tracerConfig)

    // The assertions read a flat view that mixes the reported settings (systemInfoReport, which
    // carries oomMonitoring) with the Profiler-level fields and the raw passthrough values the
    // exporters consume.
    const config = {
      ...systemInfoReport,
      tags,
      exporters,
      profilers,
      flushInterval,
      uploadCompression,
      service: tracerConfig.serviceIdentity.DD_SERVICE,
      version: tracerConfig.serviceIdentity.DD_VERSION,
      env: tracerConfig.serviceIdentity.DD_ENV,
      activation: getActivation(tracerConfig.profiling.DD_PROFILING_ENABLED),
      uploadTimeout: tracerConfig.DD_PROFILING_UPLOAD_TIMEOUT,
      pprofPrefix: tracerConfig.DD_PROFILING_PPROF_PREFIX,
    }

    return {
      config,
      warnings: [],
      errors: [],
    }
  }

  it('should have the correct defaults', () => {
    const { config } = getProfilerConfig()

    assertObjectContains(config, {
      flushInterval: 65 * 1000,
      activation: 'manual',
      v8ProfilerBugWorkaroundEnabled: true,
      allocationProfilingEnabled: false,
      cpuProfilingEnabled: samplingContextsAvailable,
      uploadCompression: {
        method: zstdOrGzip,
        level: undefined,
      },
    })
    assert.strictEqual(typeof config.service, 'string')
    assert.ok(config.service.length > 0, `Expected ${config.service.length} > 0`)
    assert.strictEqual(typeof config.version, 'string')
    assertObjectContains(config.tags, {
      service: config.service,
      version: config.version,
    })
    assert.strictEqual(config.tags.host, undefined)
    assert.deepStrictEqual(
      config.profilers.slice(0, 2).map(profiler => profiler.constructor),
      [SpaceProfiler, WallProfiler]
    )
    assert.strictEqual(
      /** @type {InstanceType<typeof WallProfiler>} */ (config.profilers[1]).codeHotspotsEnabled(),
      samplingContextsAvailable
    )
    assert.deepStrictEqual(config.exporters.map(exporter => exporter.constructor), [AgentExporter])
  })

  describe('on Bun', () => {
    let versionsStub

    beforeEach(() => {
      versionsStub = sinon.stub(process, 'versions').value({ ...process.versions, bun: '1.4.4' })
    })

    afterEach(() => {
      versionsStub.restore()
    })

    for (const env of [
      {},
      { DD_PROFILING_HEAP_ENABLED: 'true' },
      { DD_PROFILING_PROFILERS: 'wall,space,space' },
      { DD_PROFILING_PROFILERS: 'wall', DD_PROFILING_HEAP_ENABLED: 'true' },
    ]) {
      it(`should omit heap profiling and retain wall and timeline profiling with ${JSON.stringify(env)}`, () => {
        process.env = { ...env, DD_PROFILING_TIMELINE_ENABLED: 'true' }
        const { config } = getProfilerConfig()

        assert.deepStrictEqual(config.profilers.map(profiler => profiler.constructor), samplingContextsAvailable
          ? [WallProfiler, EventsProfiler]
          : [WallProfiler])
        assert.deepStrictEqual(config.profilerTypes, samplingContextsAvailable ? ['wall', 'events'] : ['wall'])
      })
    }

    it('should keep heap profiling disabled', () => {
      process.env.DD_PROFILING_HEAP_ENABLED = 'false'

      const { config } = getProfilerConfig()

      assert.ok(config.profilers.every(profiler => !(profiler instanceof SpaceProfiler)))
    })
  })

  it('should support configuration options', () => {
    process.env = {
      DD_PROFILING_EXPORTERS: 'agent,file',
      DD_PROFILING_PROFILERS: 'space,wall',
      DD_PROFILING_CODEHOTSPOTS_ENABLED: '0',
    }

    const { config } = getProfilerConfig({
      service: 'test',
      version: '1.2.3-test.0',
      url: 'http://localhost:1234/',
      reportHostname: true,
    })

    assertObjectContains(config, {
      service: 'test',
      version: '1.2.3-test.0',
      flushInterval: 65 * 1000,
      tags: {
        service: 'test',
        version: '1.2.3-test.0',
      },
    })
    assert.strictEqual(typeof config.tags.host, 'string')
    assert.strictEqual(config.exporters[0]._url.toString(), 'http://localhost:1234/')
    assert.deepStrictEqual(
      config.exporters.map(exporter => exporter.constructor),
      [AgentExporter, FileExporter]
    )
    assert.deepStrictEqual(
      config.profilers.map(profiler => profiler.constructor),
      samplingContextsAvailable
        ? [SpaceProfiler, WallProfiler, EventsProfiler]
        : [SpaceProfiler, WallProfiler]
    )
    assert.strictEqual(
      /** @type {InstanceType<typeof WallProfiler>} */ (config.profilers[1]).codeHotspotsEnabled(),
      false
    )
  })

  it('should not include host tag when reportHostname is false', () => {
    const { config } = getProfilerConfig({ reportHostname: false })

    assert.strictEqual(config.tags.host, undefined)
    assert.ok(!('host' in config.tags))
  })

  it('should not include host tag when reportHostname is not set', () => {
    const { config } = getProfilerConfig()

    assert.strictEqual(config.tags.host, undefined)
    assert.ok(!('host' in config.tags))
  })

  it('should include host tag when reportHostname is true', () => {
    const { config } = getProfilerConfig({ reportHostname: true })

    assert.strictEqual(typeof config.tags.host, 'string')
    assert.ok(config.tags.host.length > 0, `Expected ${config.tags.host.length} > 0`)
    assert.strictEqual(config.tags.host, os.hostname())
  })

  it('should use azure function metadata for tags when running as an azure function', () => {
    const { config } = getProfilerConfig(undefined, {
      '../serverless': { getIsAzureFunction: () => true },
      '../azure_metadata': { getAzureFunctionMetadata: () => ({ siteName: 'my-func' }) },
    })

    assert.strictEqual(config.tags['aas.site.name'], 'my-func')
  })

  it('should filter out invalid profilers', () => {
    process.env = {
      DD_PROFILING_PROFILERS: 'nope,also_nope',
    }

    /** @type {string[]} */
    const errors = []
    const { errorChannel } = require('../../src/log/channels')
    const subscriber = err => errors.push(err.message)
    errorChannel.subscribe(subscriber)

    try {
      const { config } = getProfilerConfig()
      assert.deepStrictEqual(config.profilers.map(profiler => profiler.constructor), [])
      assert.deepStrictEqual(errors, [
        'Unknown profiler "nope"',
        'Unknown profiler "also_nope"',
      ])
    } finally {
      errorChannel.unsubscribe(subscriber)
    }
  })

  it('should support profiler config with empty DD_PROFILING_PROFILERS', () => {
    process.env = {
      DD_PROFILING_PROFILERS: '',
    }

    const { config } = getProfilerConfig()

    assert.deepStrictEqual(config.profilers.map(profiler => profiler.constructor), [])
  })

  it('should publish invalid-compression warning to the central log warn channel', () => {
    process.env = {
      DD_PROFILING_DEBUG_UPLOAD_COMPRESSION: 'gzip-99',
    }
    const warnings = []
    const { warnChannel } = require('../../src/log/channels')
    const subscriber = msg => warnings.push(msg)
    warnChannel.subscribe(subscriber)

    try {
      getProfilerConfig()
      assert.ok(
        warnings.some(m => typeof m === 'string' && m.includes('DD_PROFILING_DEBUG_UPLOAD_COMPRESSION')),
        `Expected compression warning in: ${inspect(warnings)}`
      )
    } finally {
      warnChannel.unsubscribe(subscriber)
    }
  })

  it('should support profiler config with DD_PROFILING_PROFILERS', () => {
    process.env = {
      DD_PROFILING_PROFILERS: 'wall',
      DD_PROFILING_V8_PROFILER_BUG_WORKAROUND: '0',
    }

    const { config } = getProfilerConfig()

    assertObjectContains(config, {
      v8ProfilerBugWorkaroundEnabled: false,
      cpuProfilingEnabled: samplingContextsAvailable,
    })
    assert.deepStrictEqual(
      config.profilers.map(profiler => profiler.constructor),
      samplingContextsAvailable
        ? [WallProfiler, EventsProfiler]
        : [WallProfiler]
    )
    assert.strictEqual(
      /** @type {InstanceType<typeof WallProfiler>} */ (config.profilers[0]).codeHotspotsEnabled(),
      samplingContextsAvailable
    )
  })

  it('should treat the cpu profiler alias as a wall profiler', () => {
    process.env = {
      DD_PROFILING_PROFILERS: 'cpu',
    }

    const { config } = getProfilerConfig()

    assert.deepStrictEqual(
      config.profilers.map(profiler => profiler.constructor),
      samplingContextsAvailable
        ? [WallProfiler, EventsProfiler]
        : [WallProfiler]
    )
  })

  it('should support profiler config with DD_PROFILING_XXX_ENABLED', () => {
    process.env = {
      DD_PROFILING_PROFILERS: 'wall',
      DD_PROFILING_WALLTIME_ENABLED: '0',
      DD_PROFILING_HEAP_ENABLED: '1',
    }

    const { config } = getProfilerConfig()

    assert.deepStrictEqual(config.profilers.map(profiler => profiler.constructor), [SpaceProfiler])
  })

  it('should ensure space profiler is ordered first with DD_PROFILING_HEAP_ENABLED', () => {
    process.env = {
      DD_PROFILING_PROFILERS: 'wall',
      DD_PROFILING_HEAP_ENABLED: '1',
    }

    const { config } = getProfilerConfig()

    assert.deepStrictEqual(
      config.profilers.map(profiler => profiler.constructor),
      samplingContextsAvailable
        ? [SpaceProfiler, WallProfiler, EventsProfiler]
        : [SpaceProfiler, WallProfiler]
    )
  })

  it('should ensure space profiler order is preserved when explicitly set with DD_PROFILING_PROFILERS', () => {
    process.env = {
      DD_PROFILING_PROFILERS: 'wall,space',
      DD_PROFILING_HEAP_ENABLED: '1',
    }

    const { config } = getProfilerConfig()

    assert.deepStrictEqual(
      config.profilers.map(profiler => profiler.constructor),
      samplingContextsAvailable
        ? [WallProfiler, SpaceProfiler, EventsProfiler]
        : [WallProfiler, SpaceProfiler]
    )
  })

  it('should be able to read some env vars', () => {
    process.env = {
      DD_PROFILING_DEBUG_SOURCE_MAPS: '1',
      DD_PROFILING_HEAP_SAMPLING_INTERVAL: '1000',
      DD_PROFILING_ALLOCATION_ENABLED: 'true',
      DD_PROFILING_PPROF_PREFIX: 'test-prefix',
      DD_PROFILING_UPLOAD_TIMEOUT: '10000',
      DD_PROFILING_TIMELINE_ENABLED: '0',
    }

    const { config } = getProfilerConfig()

    assertObjectContains(config, {
      debugSourceMaps: true,
      allocationProfilingEnabled: isAtLeast26,
      heapSamplingInterval: 1000,
      pprofPrefix: 'test-prefix',
      uploadTimeout: 10000,
      timelineEnabled: false,
    })
  })

  it('should reject a non-positive heap sampling interval and keep the default', () => {
    process.env = {
      DD_PROFILING_HEAP_SAMPLING_INTERVAL: '0',
    }

    const { config } = getProfilerConfig()

    assert.strictEqual(config.heapSamplingInterval, 524_288)
  })

  it('should disable allocation profiling on unsupported Node.js versions', () => {
    process.env = {
      DD_PROFILING_ALLOCATION_ENABLED: 'true',
    }

    const { config } = getProfilerConfig(undefined, {
      '../../../../version': { NODE_MAJOR: 25 },
    })

    assert.strictEqual(config.allocationProfilingEnabled, false)
  })

  it('should enable allocation profiling on supported Node.js versions', () => {
    process.env = {
      DD_PROFILING_ALLOCATION_ENABLED: 'true',
    }

    const { config } = getProfilerConfig(undefined, {
      '../../../../version': { NODE_MAJOR: 26 },
    })

    assert.strictEqual(config.allocationProfilingEnabled, true)
  })

  it('should deduplicate profilers', () => {
    process.env = {
      DD_PROFILING_PROFILERS: 'wall,wall',
      DD_PROFILING_WALLTIME_ENABLED: '1',
    }

    const { config } = getProfilerConfig()

    assert.deepStrictEqual(
      config.profilers.map(profiler => profiler.constructor),
      samplingContextsAvailable
        ? [WallProfiler, EventsProfiler]
        : [WallProfiler]
    )
  })

  it('should not duplicate the wall profiler when the cpu alias meets DD_PROFILING_WALLTIME_ENABLED', () => {
    process.env = {
      DD_PROFILING_PROFILERS: 'cpu',
      DD_PROFILING_WALLTIME_ENABLED: '1',
    }

    const { config } = getProfilerConfig()

    assert.deepStrictEqual(
      config.profilers.map(profiler => profiler.constructor),
      samplingContextsAvailable
        ? [WallProfiler, EventsProfiler]
        : [WallProfiler]
    )
  })

  it('should prioritize non-experimental env variables and warn about experimental ones', function () {
    if (!samplingContextsAvailable) {
      this.skip()
      return
    }

    process.env = {
      DD_PROFILING_PROFILERS: 'wall',
      DD_PROFILING_CODEHOTSPOTS_ENABLED: '0',
      DD_PROFILING_EXPERIMENTAL_CODEHOTSPOTS_ENABLED: '1',
      DD_PROFILING_ENDPOINT_COLLECTION_ENABLED: '0',
      DD_PROFILING_EXPERIMENTAL_ENDPOINT_COLLECTION_ENABLED: '1',
    }

    const { config } = getProfilerConfig()

    assert.deepStrictEqual(
      config.profilers.map(profiler => profiler.constructor),
      [WallProfiler, EventsProfiler]
    )
    assert.strictEqual(
      /** @type {InstanceType<typeof WallProfiler>} */ (config.profilers[0]).codeHotspotsEnabled(),
      false
    )
    assert.strictEqual(
      /** @type {InstanceType<typeof WallProfiler>} */ (config.profilers[0]).endpointCollectionEnabled(),
      false
    )
  })

  it('should disable code hotspots on unsupported platforms', function () {
    process.env = {
      DD_PROFILING_CODEHOTSPOTS_ENABLED: '1',
    }

    const { config } = getProfilerConfig()

    assert.strictEqual(config.codeHotspotsEnabled, samplingContextsAvailable)
  })

  it('should disable endpoint collection on unsupported platforms', function () {
    process.env = {
      DD_PROFILING_ENDPOINT_COLLECTION_ENABLED: '1',
    }

    const { config } = getProfilerConfig()

    assert.strictEqual(config.endpointCollectionEnabled, samplingContextsAvailable)
  })

  it('should disable CPU profiling on unsupported platforms', function () {
    process.env = {
      DD_PROFILING_CPU_ENABLED: '1',
    }

    const { config } = getProfilerConfig()

    assert.strictEqual(config.cpuProfilingEnabled, samplingContextsAvailable)
  })

  it('should disable timeline view on unsupported platforms', function () {
    process.env = {
      DD_PROFILING_TIMELINE_ENABLED: '1',
    }

    const { config } = getProfilerConfig()

    assert.strictEqual(config.timelineEnabled, samplingContextsAvailable)
  })

  it('should disable OOM monitoring on unsupported platforms', function () {
    process.env = {
      DD_PROFILING_EXPERIMENTAL_OOM_MONITORING_ENABLED: '1',
    }

    const { config } = getProfilerConfig()

    assert.strictEqual(config.oomMonitoring.enabled, oomMonitoringSupported)
  })

  it('should support tags', () => {
    const tags = {
      env: 'dev',
    }

    const { config } = getProfilerConfig({ tags })

    assertObjectContains(config.tags, tags)
  })

  it('should prioritize options over tags', () => {
    const env = 'prod'
    const service = 'foo'
    const version = '1.2.3'
    const tags = {
      env: 'dev',
      service: 'bar',
      version: '3.2.1',
    }

    const { config } = getProfilerConfig({ env, service, version, tags })

    assertObjectContains(config.tags, { env, service, version })
  })

  it('should add source code integration tags if git metadata is available', () => {
    const DUMMY_GIT_SHA = '13851f2b092e97acebab1b73f6c0e7818e795b50'
    const DUMMY_REPOSITORY_URL = 'git@github.com:DataDog/sci_git_example.git'

    process.env = {
      DD_GIT_COMMIT_SHA: DUMMY_GIT_SHA,
      DD_GIT_REPOSITORY_URL: DUMMY_REPOSITORY_URL,
    }

    const { config } = getProfilerConfig()

    assertObjectContains(config.tags, { 'git.repository_url': DUMMY_REPOSITORY_URL, 'git.commit.sha': DUMMY_GIT_SHA })
  })

  it('should support IPv6 hostname', () => {
    const { config } = getProfilerConfig({
      hostname: '::1',
      port: '8126',
    })

    const exporterUrl = config.exporters[0]._url.toString()
    const expectedUrl = new URL('http://[::1]:8126').toString()

    assert.strictEqual(exporterUrl, expectedUrl)
  })

  it('should support OOM heap profiler configuration', () => {
    process.env = {
      DD_PROFILING_EXPERIMENTAL_OOM_MONITORING_ENABLED: 'false',
    }

    const { config } = getProfilerConfig()

    // The reported settings no longer carry the export command; that is the space profiler's
    // runtime concern and is covered in profilers/space.spec.js.
    assert.deepStrictEqual(config.oomMonitoring, {
      enabled: false,
      heapLimitExtensionSize: 'auto',
      maxHeapExtensionCount: 0,
      exportStrategies: [],
    })
  })

  it('should enable OOM heap profiler by default and use process as default strategy', () => {
    const { config } = getProfilerConfig({ reportHostname: true })

    if (oomMonitoringSupported) {
      assert.deepStrictEqual(config.oomMonitoring, {
        enabled: true,
        heapLimitExtensionSize: 'auto',
        maxHeapExtensionCount: 0,
        exportStrategies: ['process'],
      })
    } else {
      assert.strictEqual(config.oomMonitoring.enabled, false)
    }
  })

  it('should allow configuring exporters through DD_PROFILING_EXPORTERS', () => {
    /** @type {Array<[string, (typeof AgentExporter | typeof FileExporter)[]]>} */
    const checks = [
      ['agent', [AgentExporter]],
      ['agent,file', [AgentExporter, FileExporter]],
    ]

    for (const [exporters, expected] of checks) {
      process.env = {
        DD_PROFILING_EXPORTERS: exporters,
      }

      const { config } = getProfilerConfig()

      assert.deepStrictEqual(config.exporters.map(exporter => exporter.constructor), expected)
    }
  })

  it('should send profiles as OTLP in place of the agent with OTEL_PROFILES_EXPORTER=otlp', () => {
    /** @type {Array<[string, (typeof FileExporter | typeof OtlpProfilesExporter)[]]>} */
    const checks = [
      ['agent', [OtlpProfilesExporter]],
      ['agent,file', [OtlpProfilesExporter, FileExporter]],
      ['file', [FileExporter]],
    ]

    for (const [exporters, expected] of checks) {
      process.env = {
        DD_PROFILING_EXPORTERS: exporters,
        OTEL_PROFILES_EXPORTER: 'otlp',
      }

      const { config } = getProfilerConfig()

      assert.deepStrictEqual(config.exporters.map(exporter => exporter.constructor), expected)
      assert.strictEqual(config.otlpExportEnabled, true)
    }
  })

  it('should not collect timeline events when profiles are sent as OTLP', () => {
    process.env = {
      DD_PROFILING_PROFILERS: 'wall',
      DD_PROFILING_TIMELINE_ENABLED: '1',
      OTEL_PROFILES_EXPORTER: 'otlp',
    }

    const { config } = getProfilerConfig()

    assert.deepStrictEqual(config.profilers.map(profiler => profiler.constructor), [WallProfiler])
  })

  it('should allow configuring profilers through DD_PROFILING_PROFILERS', () => {
    /** @type {Array<Array<string | typeof SpaceProfiler | typeof WallProfiler | typeof EventsProfiler>>} */
    const checks = [
      ['space', SpaceProfiler],
      ['wall', WallProfiler, EventsProfiler],
      ['space,wall', SpaceProfiler, WallProfiler, EventsProfiler],
      ['wall,space', WallProfiler, SpaceProfiler, EventsProfiler],
    ].map(profilers => profilers.filter(profiler => samplingContextsAvailable || profiler !== EventsProfiler))

    for (const check of checks) {
      const profilers = /** @type {string} */ (check[0])
      const expected = /** @type {Array<typeof SpaceProfiler | typeof WallProfiler | typeof EventsProfiler>} */ (
        check.slice(1)
      )
      process.env = {
        DD_PROFILING_PROFILERS: profilers,
      }

      const { config } = getProfilerConfig()

      assert.deepStrictEqual(config.profilers.map(profiler => profiler.constructor), expected)
    }
  })

  if (oomMonitoringSupported) {
    it('should support OOM heap profiler configuration', function () {
      process.env = {
        DD_PROFILING_EXPERIMENTAL_OOM_MONITORING_ENABLED: '1',
        DD_PROFILING_EXPERIMENTAL_OOM_HEAP_LIMIT_EXTENSION_SIZE: 'auto',
        DD_PROFILING_EXPERIMENTAL_OOM_MAX_HEAP_EXTENSION_COUNT: '2',
        DD_PROFILING_EXPERIMENTAL_OOM_EXPORT_STRATEGIES: 'process,async,process',
      }

      const { config } = getProfilerConfig({ reportHostname: true, tags: {} })

      // Duplicate strategies collapse to a validated, de-duplicated list.
      assert.deepStrictEqual(config.oomMonitoring, {
        enabled: true,
        heapLimitExtensionSize: 'auto',
        maxHeapExtensionCount: 2,
        exportStrategies: ['process', 'async'],
      })
    })

    it('should drop an unknown OOM export strategy', () => {
      process.env = {
        DD_PROFILING_EXPERIMENTAL_OOM_MONITORING_ENABLED: '1',
        DD_PROFILING_EXPERIMENTAL_OOM_EXPORT_STRATEGIES: 'bogus,process',
      }

      const { config } = getProfilerConfig()

      // An unrecognized strategy is logged as an error and dropped from the validated list.
      assert.deepStrictEqual(config.oomMonitoring.exportStrategies, ['process'])
    })
  }

  describe('async context', () => {
    const isSupported = samplingContextsAvailable && isACFActive
    describe('where supported', () => {
      it('should be on by default', function () {
        if (!isSupported) {
          this.skip()
        } else {
          const { config } = getProfilerConfig()
          assert.strictEqual(config.asyncContextFrameEnabled, true)
        }
      })

      it('can be turned off by env var', function () {
        if (!isSupported) {
          this.skip()
        } else {
          process.env = {
            DD_PROFILING_ASYNC_CONTEXT_FRAME_ENABLED: '0',
          }

          const { config } = getProfilerConfig()
          assert.strictEqual(config.asyncContextFrameEnabled, false)
        }
      })
    })

    describe('where not supported', function () {
      it('should be off by default', function () {
        if (isSupported) {
          this.skip()
        } else {
          const { config } = getProfilerConfig()
          assert.strictEqual(config.asyncContextFrameEnabled, false)
        }
      })

      it('can not be turned on by env var', function () {
        if (isSupported) {
          this.skip()
        } else {
          process.env = {
            DD_PROFILING_ASYNC_CONTEXT_FRAME_ENABLED: '1',
          }

          const { config } = getProfilerConfig()
          assert.strictEqual(config.asyncContextFrameEnabled, false)
        }
      })

      it('stays off when explicitly disabled by env var', function () {
        if (isSupported) {
          this.skip()
        } else {
          process.env = {
            DD_PROFILING_ASYNC_CONTEXT_FRAME_ENABLED: '0',
          }

          const { config } = getProfilerConfig()
          assert.strictEqual(config.asyncContextFrameEnabled, false)
        }
      })

      it('does not warn when left at its default', function () {
        if (isSupported) {
          this.skip()
        } else {
          assert.deepStrictEqual(getAsyncContextFrameWarnings(), [])
        }
      })

      it('warns only when explicitly opted in', function () {
        if (isSupported) {
          this.skip()
        } else {
          const warnings = getAsyncContextFrameWarnings({ DD_PROFILING_ASYNC_CONTEXT_FRAME_ENABLED: '1' })
          assert.strictEqual(warnings.length, 1)
          // On Windows the tracer config deactivates the option before the profiler reads it, so the
          // warning comes from the config layer; elsewhere the profiler derivation owns it.
          assert.match(warnings[0], process.platform === 'win32'
            ? /DD_PROFILING_ASYNC_CONTEXT_FRAME_ENABLED is not supported on Windows/
            : /DD_PROFILING_ASYNC_CONTEXT_FRAME_ENABLED was set .*it will have no effect/)
        }
      })
    })

    // Logging is only wired up when it is enabled, so capture the warning through
    // a real logger with DD_TRACE_DEBUG on, the same way the upload compression
    // tests do, rather than reaching into the unexported derivation function.
    function getAsyncContextFrameWarnings (extraEnv = {}) {
      process.env = { ...extraEnv, DD_TRACE_DEBUG: '1' }
      const warnings = []
      const logger = {
        debug () {},
        info () {},
        error () {},
        warn (message) { warnings.push(message) },
      }
      getProfilerConfig({ logger })
      return warnings.filter(
        message => typeof message === 'string' && message.includes('DD_PROFILING_ASYNC_CONTEXT_FRAME_ENABLED')
      )
    }
  })

  describe('upload compression settings', () => {
    const expectConfig = (env, method, level, warning) => {
      process.env = env === undefined
        ? {}
        : { DD_PROFILING_DEBUG_UPLOAD_COMPRESSION: env }

      process.env.DD_TRACE_DEBUG = '1'

      /** @type {string[]} */
      const warnings = []
      const logger = {
        debug () {},
        info () {},
        warn (message) {
          warnings.push(message)
        },
        error () {},
      }

      const { config } = getProfilerConfig({ logger })
      const compressionWarnings = warnings.filter(message => {
        return typeof message === 'string' && message.includes('DD_PROFILING_DEBUG_UPLOAD_COMPRESSION')
      })

      if (warning) {
        const joined = compressionWarnings.join('\n')
        assert.ok(joined.includes(warning), `Expected warning "${warning}" in:\n${joined}`)
      } else {
        assert.deepStrictEqual(compressionWarnings, [])
      }

      assert.deepStrictEqual(config.uploadCompression, { method, level })
    }

    it('should accept known methods', () => {
      expectConfig(undefined, zstdOrGzip, undefined)
      expectConfig('off', 'off', undefined)
      expectConfig('on', zstdOrGzip, undefined)
      expectConfig('gzip', 'gzip', undefined)
      expectConfig('zstd', 'zstd', undefined)
    })

    it('should reject unknown methods', () => {
      expectConfig('foo', zstdOrGzip, undefined, "Invalid value: 'foo' for ")
    })

    it('should accept supported compression levels in methods that support levels', () => {
      /** @type {Array<[string, number]>} */
      const methods = [['gzip', 9], ['zstd', 22]]
      methods.forEach(([method, maxLevel]) => {
        for (let i = 1; i <= maxLevel; i++) {
          expectConfig(`${method}-${i}`, method, i)
        }
      })
    })

    it('should reject invalid compression levels in methods that support levels', () => {
      ['gzip', 'zstd'].forEach((method) => {
        expectConfig(`${method}-foo`, zstdOrGzip, undefined,
          `Invalid value: '${method}-foo' for DD_PROFILING_DEBUG_UPLOAD_COMPRESSION (source: env_var), picked default`)
      })
    })

    it('should reject compression levels in methods that do not support levels', () => {
      ['on', 'off'].forEach((method) => {
        expectConfig(`${method}-3`, zstdOrGzip, undefined,
          `Invalid value: '${method}-3' for DD_PROFILING_DEBUG_UPLOAD_COMPRESSION (source: env_var), picked default`)
        expectConfig(`${method}-foo`, zstdOrGzip, undefined,
          `Invalid value: '${method}-foo' for DD_PROFILING_DEBUG_UPLOAD_COMPRESSION (source: env_var), picked default`)
      })
    })

    it('should reject out-of-range compression levels', () => {
      // The `allowed` pattern caps gzip at 9 and zstd at 22, so the first out-of-range level on each
      // side is rejected and falls back to the default rather than being clamped.
      expectConfig('gzip-0', zstdOrGzip, undefined, "Invalid value: 'gzip-0'")
      expectConfig('gzip-10', zstdOrGzip, undefined, "Invalid value: 'gzip-10'")
      expectConfig('gzip-3.14', zstdOrGzip, undefined, "Invalid value: 'gzip-3.14'")
      expectConfig('zstd-0', zstdOrGzip, undefined, "Invalid value: 'zstd-0'")
      expectConfig('zstd-23', zstdOrGzip, undefined, "Invalid value: 'zstd-23'")
      expectConfig('zstd-3.14', zstdOrGzip, undefined, "Invalid value: 'zstd-3.14'")
    })
  })

  describe('getActivation', () => {
    it('should map the canonical profiling.DD_PROFILING_ENABLED value to an activation', () => {
      assert.strictEqual(getActivation('auto'), 'auto')
      assert.strictEqual(getActivation('true'), 'manual')
      assert.strictEqual(getActivation('false'), 'unknown')
      assert.strictEqual(getActivation(undefined), 'unknown')
    })
  })
})
