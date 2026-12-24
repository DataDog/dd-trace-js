'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')

const { afterEach, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')

require('../setup/core')

const { channel } = require('../../../datadog-instrumentations/src/helpers/instrument')
const NodeTestPlugin = require('../../../datadog-plugin-node-test/src')
const { DI_ERROR_DEBUG_INFO_CAPTURED } = require('../../src/plugins/util/test')

const startCh = channel('ci:node-test:test:start')
const finishCh = channel('ci:node-test:test:finish')

describe('node:test plugin', () => {
  let di
  let plugin

  beforeEach(() => {
    plugin = new NodeTestPlugin({
      _exporter: { exportDiLogs: sinon.spy(), flush: sinon.spy() },
      _config: { testOptimization: {} },
    })
    plugin.configure({ enabled: true, tracing: {} }, false)

    let numProbes = 0
    di = {
      addLineProbe: sinon.stub().callsFake(() => [`probe-${++numProbes}`, Promise.resolve()]),
      removeProbe: sinon.stub().resolves(),
      waitForInFlightBreakpointHits: sinon.stub().resolves(),
    }
    plugin.di = di
    plugin.repositoryRoot = path.join(__dirname, '../../../..')
    sinon.stub(plugin, 'telemetry').get(() => ({ ciVisEvent: sinon.spy() }))
    sinon.stub(plugin, 'getTestTelemetryTags').returns({})
    sinon.stub(plugin, 'startTestSpan').callsFake(() => {
      const context = {
        _isFinished: false,
        _trace: { started: [], finished: [] },
        toTraceId: () => '1',
        toSpanId: () => '2',
      }
      return {
        _startTime: 0,
        context: () => context,
        finish: () => { context._isFinished = true },
        setTag: sinon.spy(),
      }
    })
  })

  afterEach(() => {
    plugin.configure({ enabled: false, tracing: {} }, false)
    sinon.restore()
  })

  function createTest () {
    const execution = { isInside: other => other === execution }
    /** @param {boolean} isRetry */
    const start = (isRetry) => {
      const ctx = {
        annotations: {},
        execution,
        mightHitProbe: isRetry,
        testName: 'test',
        testSuiteAbsolutePath: __filename,
      }
      startCh.runStores(ctx, () => {})
      return ctx.currentStore.span
    }
    /**
     * @param {object} span
     * @param {object} attempt
     */
    const finish = async (span, attempt) => {
      const promises = {}
      finishCh.publish({ duration: 1, execution, promises, span, ...attempt })
      await promises.wait
    }
    return { start, finish }
  }

  /** @param {string} id */
  function createSnapshot (id) {
    return { snapshot: { id: 'snapshot', probe: { id, location: { file: 'file.js', lines: ['1'] } }, stack: [] } }
  }

  it('ignores snapshots from the probe of another test', async () => {
    const error = new Error('failed')
    const first = createTest()
    await first.finish(first.start(false), { status: 'fail', error, shouldSetProbe: true, willRetry: true })
    await first.finish(first.start(true), { status: 'pass', mightHitProbe: true })

    const second = createTest()
    await second.finish(second.start(false), { status: 'fail', error, shouldSetProbe: true, willRetry: true })
    const span = second.start(true)
    assert.equal(di.addLineProbe.callCount, 2)
    const [onFirstHit, onSecondHit] = di.addLineProbe.args.map(([, onHit]) => onHit)

    onFirstHit(createSnapshot('probe-1'))
    sinon.assert.neverCalledWith(span.setTag, DI_ERROR_DEBUG_INFO_CAPTURED)

    onSecondHit(createSnapshot('probe-2'))
    sinon.assert.calledWith(span.setTag, DI_ERROR_DEBUG_INFO_CAPTURED, 'true')
  })
})
