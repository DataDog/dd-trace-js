'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const { channel } = require('dc-polyfill')
const { describe, it, beforeEach, afterEach } = require('mocha')
const proxyquire = require('proxyquire').noCallThru()
const sinon = require('sinon')

require('../../setup/core')
const { AgentExporter } = require('../../../src/profiling/exporters/agent')
const { FileExporter } = require('../../../src/profiling/exporters/file')

// Map the legacy flat test options onto the production constructor shape.
const identityRefreshChannel = channel('datadog:identity:refresh')
const activeProfilers = []

function makeSpace (Cls, {
  allocationProfilingEnabled = false,
  heapSamplingInterval = 512 * 1024,
  oomMonitoringEnabled = false,
  heapLimitExtensionSize = 0,
  maxHeapExtensionCount = 0,
  exportStrategies = [],
  tags = {},
  exporters = [],
  otlp = false,
} = {}) {
  const profiler = new Cls({
    OTEL_PROFILES_EXPORTER: otlp ? 'otlp' : undefined,
    DD_PROFILING_HEAP_SAMPLING_INTERVAL: heapSamplingInterval,
    DD_PROFILING_ALLOCATION_ENABLED: allocationProfilingEnabled,
    DD_PROFILING_EXPERIMENTAL_OOM_MONITORING_ENABLED: oomMonitoringEnabled,
    DD_PROFILING_EXPERIMENTAL_OOM_HEAP_LIMIT_EXTENSION_SIZE: heapLimitExtensionSize,
    DD_PROFILING_EXPERIMENTAL_OOM_MAX_HEAP_EXTENSION_COUNT: maxHeapExtensionCount,
    DD_PROFILING_EXPERIMENTAL_OOM_EXPORT_STRATEGIES: exportStrategies,
    tags,
  }, { tags: { ...tags }, exporters })
  activeProfilers.push(profiler)
  return profiler
}

const exporterCliPath = path.join(__dirname, '../../../src/profiling', 'exporter_cli.js')

describe('profilers/native/space', () => {
  let NativeSpaceProfiler
  let logger
  let pprof
  let captured0

  beforeEach(() => {
    activeProfilers.length = 0
    logger = { error: sinon.stub() }
    captured0 = { visit: sinon.stub().returns({ hasMissingMapFiles: false }) }
    pprof = {
      heap: {
        start: sinon.stub(),
        stop: sinon.stub(),
        capture: sinon.stub().returns(captured0),
        monitorOutOfMemory: sinon.stub(),
        CallbackMode: { Async: 1 },
      },
    }

    NativeSpaceProfiler = proxyquire('../../../src/profiling/profilers/space', {
      '@datadog/pprof': pprof,
      '../../log': logger,
    })
  })

  afterEach(() => {
    for (const profiler of activeProfilers) {
      profiler.stop()
    }
  })

  it('should start the internal space profiler', () => {
    const profiler = makeSpace(NativeSpaceProfiler, { allocationProfilingEnabled: false })

    profiler.start()

    sinon.assert.calledOnce(pprof.heap.start)
  })

  it('should use the provided configuration options', () => {
    const heapSamplingInterval = 1024
    const profiler = makeSpace(NativeSpaceProfiler, { heapSamplingInterval, allocationProfilingEnabled: false })

    profiler.start()

    sinon.assert.calledOnce(pprof.heap.start)
    sinon.assert.calledWith(pprof.heap.start, heapSamplingInterval, 64, false)
  })

  it('should enable allocation profiling when configured', () => {
    const profiler = makeSpace(NativeSpaceProfiler, { allocationProfilingEnabled: true })

    profiler.start()

    sinon.assert.calledOnceWithExactly(pprof.heap.start, 512 * 1024, 64, true)
  })

  it('should report whether it collects allocations, as started', () => {
    const profiler = makeSpace(NativeSpaceProfiler, { allocationProfilingEnabled: true })
    assert.strictEqual(profiler.collectsAllocations, false)

    profiler.start()
    assert.strictEqual(profiler.collectsAllocations, true)

    assert.strictEqual(makeSpace(NativeSpaceProfiler, { allocationProfilingEnabled: false }).collectsAllocations, false)
  })

  it('should stop the internal space profiler', () => {
    const profiler = makeSpace(NativeSpaceProfiler)

    assert.strictEqual(profiler.isStarted(), false)
    profiler.start()
    assert.strictEqual(profiler.isStarted(), true)
    profiler.stop()
    assert.strictEqual(profiler.isStarted(), false)

    sinon.assert.calledOnce(pprof.heap.stop)
  })

  it('should not provide info', () => {
    const profiler = makeSpace(NativeSpaceProfiler)

    assert.strictEqual(profiler.getInfo(), undefined)
  })

  it('should capture profiles from the pprof space profiler', () => {
    const profiler = makeSpace(NativeSpaceProfiler)

    profiler.start()

    const captured = profiler.capture(true)
    assert.strictEqual(profiler.isStarted(), true)

    assert.strictEqual(captured, captured0)
    // Visiting is left to the caller
    sinon.assert.notCalled(captured0.visit)
  })

  it('should capture profiles from the pprof space profiler and stop profiler if not restarted', () => {
    const profiler = makeSpace(NativeSpaceProfiler)

    profiler.start()

    const captured = profiler.capture(false)
    assert.strictEqual(profiler.isStarted(), false)

    assert.strictEqual(captured, captured0)
  })

  it('should capture profiles with the mapper and pprof thread labels', () => {
    const profiler = makeSpace(NativeSpaceProfiler)
    const mapper = {}
    profiler.start({ mapper })

    profiler.capture(true)

    sinon.assert.calledOnceWithExactly(pprof.heap.capture, sinon.match({ sourceMapper: mapper }))
    const { generateLabels } = pprof.heap.capture.firstCall.args[0]
    assert.deepStrictEqual(Object.keys(generateLabels()), ['thread name', 'thread id', 'os thread id'])
  })

  it('should capture profiles with the semantic conventions\' thread labels for OTLP', () => {
    const profiler = makeSpace(NativeSpaceProfiler, { otlp: true })
    profiler.start()

    profiler.capture(true)

    const { generateLabels } = pprof.heap.capture.firstCall.args[0]
    assert.deepStrictEqual(generateLabels(), {
      'thread.name': 'Main Event Loop',
      'thread.id': 0,
      'process.context.label.datadog.os_thread_id': require('@datadog/pprof').getNativeThreadId().toString(),
    })
  })

  it('should build pprof profiles with the columns for server-side unminification in their own field', () => {
    assert.deepStrictEqual(makeSpace(NativeSpaceProfiler).pprofBuilderOptions, { columnNumbers: 'emit' })
  })

  it('should not monitor out of memory when OOM monitoring is disabled', () => {
    const profiler = makeSpace(NativeSpaceProfiler, { oomMonitoringEnabled: false })

    profiler.start()

    sinon.assert.notCalled(pprof.heap.monitorOutOfMemory)
  })

  it('should monitor out of memory with the agent export command for the process strategy', () => {
    const url = new URL('http://127.0.0.1:8126/')
    const profiler = makeSpace(NativeSpaceProfiler, {
      oomMonitoringEnabled: true,
      heapLimitExtensionSize: 1_000_000,
      maxHeapExtensionCount: 2,
      exportStrategies: ['process', 'async'],
      tags: { service: 'test-service' },
      exporters: [new AgentExporter({ url, DD_PROFILING_UPLOAD_TIMEOUT: 60_000 })],
    })

    profiler.start()

    sinon.assert.calledOnce(pprof.heap.monitorOutOfMemory)
    const [heapLimitExtensionSize, maxHeapExtensionCount, logsEnabled, exportCommand, , callbackMode] =
      pprof.heap.monitorOutOfMemory.firstCall.args
    assert.strictEqual(heapLimitExtensionSize, 1_000_000)
    assert.strictEqual(maxHeapExtensionCount, 2)
    assert.strictEqual(logsEnabled, false)
    assert.deepStrictEqual(exportCommand, [
      process.execPath,
      exporterCliPath,
      'http://127.0.0.1:8126/',
      'service:test-service,snapshot:on_oom',
      'space',
    ])
    assert.strictEqual(callbackMode, pprof.heap.CallbackMode.Async)
  })

  it('should pass automatic heap limit extension sizing to pprof', () => {
    const profiler = makeSpace(NativeSpaceProfiler, {
      oomMonitoringEnabled: true,
      heapLimitExtensionSize: 'auto',
    })

    profiler.start()

    assert.strictEqual(pprof.heap.monitorOutOfMemory.firstCall.args[0], 'auto')
  })

  it('should target the file URL in the export command for the file exporter', () => {
    const profiler = makeSpace(NativeSpaceProfiler, {
      oomMonitoringEnabled: true,
      exportStrategies: ['process'],
      exporters: [new FileExporter({ DD_PROFILING_PPROF_PREFIX: '/tmp/profile-' })],
    })

    profiler.start()

    const exportCommand = pprof.heap.monitorOutOfMemory.firstCall.args[3]
    assert.deepStrictEqual(exportCommand, [
      process.execPath,
      exporterCliPath,
      pathToFileURL('/tmp/profile-').toString(),
      'snapshot:on_oom',
      'space',
    ])
  })

  it('should omit the export command for non-process strategies', () => {
    const profiler = makeSpace(NativeSpaceProfiler, {
      oomMonitoringEnabled: true,
      exportStrategies: ['logs'],
      exporters: [],
    })

    profiler.start()

    const [, , logsEnabled, exportCommand] = pprof.heap.monitorOutOfMemory.firstCall.args
    assert.strictEqual(logsEnabled, true)
    assert.deepStrictEqual(exportCommand, [])
  })

  it('refreshes the OOM destination without restarting heap sampling', () => {
    const exporter = new AgentExporter({ url: new URL('http://original:8126'), DD_PROFILING_UPLOAD_TIMEOUT: 60_000 })
    const profiler = makeSpace(NativeSpaceProfiler, {
      oomMonitoringEnabled: true,
      exportStrategies: ['process'],
      exporters: [exporter],
    })
    profiler.start()
    const url = new URL('unix:///tmp/updated-agent.socket')
    exporter.configure({ url })
    profiler.refreshExportConfiguration()

    sinon.assert.calledOnce(pprof.heap.start)
    sinon.assert.notCalled(pprof.heap.stop)
    sinon.assert.calledTwice(pprof.heap.monitorOutOfMemory)
    assert.strictEqual(pprof.heap.monitorOutOfMemory.secondCall.args[3][2], url.href)
    profiler.stop()
    profiler.refreshExportConfiguration()
    sinon.assert.calledTwice(pprof.heap.monitorOutOfMemory)
  })

  it('should re-register the OOM export command with refreshed tags', () => {
    const url = new URL('http://127.0.0.1:8126/')
    const tags = { 'runtime-id': 'initial-id' }
    const profiler = makeSpace(NativeSpaceProfiler, {
      oomMonitoringEnabled: true,
      exportStrategies: ['process'],
      tags,
      exporters: [new AgentExporter({ url, DD_PROFILING_UPLOAD_TIMEOUT: 60_000 })],
    })

    profiler.start()
    tags['runtime-id'] = 'refreshed-id'
    identityRefreshChannel.publish()

    sinon.assert.calledTwice(pprof.heap.monitorOutOfMemory)
    const exportCommand = pprof.heap.monitorOutOfMemory.secondCall.args[3]
    assert.deepStrictEqual(exportCommand, [
      process.execPath,
      exporterCliPath,
      'http://127.0.0.1:8126/',
      'runtime-id:refreshed-id,snapshot:on_oom',
      'space',
    ])

    profiler.stop()
    tags['runtime-id'] = 'another-id'
    identityRefreshChannel.publish()

    sinon.assert.calledTwice(pprof.heap.monitorOutOfMemory)
  })

  it('should contain OOM export refresh failures', () => {
    const error = new Error('boom')
    const profiler = makeSpace(NativeSpaceProfiler, {
      oomMonitoringEnabled: true,
      exportStrategies: ['process'],
    })

    profiler.start()
    pprof.heap.monitorOutOfMemory.onSecondCall().throws(error)

    identityRefreshChannel.publish()
    sinon.assert.calledOnceWithExactly(logger.error, error)
  })
})
