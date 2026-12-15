'use strict'

const assert = require('node:assert/strict')
const { setImmediate: setImmediatePromise } = require('node:timers/promises')
const workerThreads = require('node:worker_threads')

const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../../setup/mocha')

const { LARGE_OBJECT_SKIP_THRESHOLD } = require('../../../src/debugger/devtools_client/snapshot/constants')
const { EVENT_TYPE, GuardrailMetrics, INCOMPLETE_REASON } = require('../../../src/debugger/guardrail-metrics')
const { PauseDurationHistogram } = require('../../../src/debugger/pause-duration-histogram')
const { installProbeSampler } = require('../../../src/debugger/probe_sampler')
const {
  CONDITION_ERROR_FLAG,
  MAX_SAMPLED_PROBES_PER_PAUSE,
} = require('../../../src/debugger/probe_sampler_constants')

const breakpoint = { file: 'file.js', line: 1 }
const breakpointId = 'breakpoint-id'
const scriptId = 'script-id'
const path = `/path/to/${breakpoint.file}`
const url = `file://${path}`
const functionName = 'myFn'
const parentThreadId = 'my-parent-thread-id'
const event = {
  params: {
    reason: 'other',
    hitBreakpoints: [breakpointId],
    callFrames: [{
      callFrameId: 'call-frame-id',
      functionName,
      location: { scriptId, lineNumber: breakpoint.line - 1, columnNumber: 0 },
    }],
  },
}

describe('onPause', function () {
  /**
   * @typedef {{
   *   on: sinon.SinonSpy & { args: Array<[string, Function]> },
   *   post: sinon.SinonStub,
   *   emit: sinon.SinonSpy,
   *   '@noCallThru'?: boolean
   * }} MockSession
   */
  /** @type {MockSession} */
  let session
  /** @type {sinon.SinonStub & { drain: sinon.SinonStub }} */
  let send
  /** @type {Function} */
  let onPaused
  /** @type {sinon.SinonSpy} */
  let ackEmitting
  /** @type {sinon.SinonStub} */
  let refreshBreakpoints
  /** @type {import('../../../src/debugger/devtools_client/state')} */
  let state
  /** @type {Int32Array} */
  let sampledProbeIndexes
  /** @type {{ error: sinon.SinonSpy, debug: sinon.SinonSpy, '@noCallThru': boolean }} */
  let log
  /** @type {PauseDurationHistogram} */
  let pauseDurations
  /** @type {{ once: sinon.SinonSpy, on: sinon.SinonSpy, postMessage: sinon.SinonSpy }} */
  let shutdownPort
  let drainStatuses

  beforeEach(async function () {
    shutdownPort = { once: sinon.spy(), on: sinon.spy(), postMessage: sinon.spy() }
    drainStatuses = sinon.stub().resolves()
    ackEmitting = sinon.spy()
    refreshBreakpoints = sinon.stub().resolves()
    log = {
      error: sinon.spy(),
      debug: sinon.spy(),
      '@noCallThru': true,
    }

    session = {
      on: sinon.spy((event, listener) => {
        if (event === 'Debugger.scriptParsed') {
          listener({ params: { scriptId, url } })
        }
      }),
      post: sinon.stub().callsFake((method, params) => {
        if (method === 'Debugger.evaluateOnCallFrame') {
          return Promise.resolve({ result: { value: [{}] } })
        }
        return Promise.resolve({})
      }),
      emit: sinon.spy(),
      '@noCallThru': true,
    }

    const config = {
      service: 'my-service',
      runtimeId: 'my-runtime-id',
      parentThreadId,
      dynamicInstrumentation: {
        captureTimeoutNs: 15_000_000n, // Default value is 15ms
        evaluationTimeoutNs: 10_000_000n, // The time budget tests assume 10ms rather than the 50ms default
        DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS: [],
        DD_DYNAMIC_INSTRUMENTATION_REDACTION_EXCLUDED_IDENTIFIERS: [],
      },
      propagateProcessTags: { enabled: false },
      '@noCallThru': true,
    }

    send = Object.assign(sinon.stub(), { drain: sinon.stub().resolves() })
    send['@noCallThru'] = true
    sampledProbeIndexes = new Int32Array(installProbeSampler(
      new GuardrailMetrics(GuardrailMetrics.createBuffer()),
      { dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS: 10 } }
    ))
    const pauseDurationBuffer = PauseDurationHistogram.createBuffer()
    pauseDurations = new PauseDurationHistogram(pauseDurationBuffer)

    state = proxyquire('../../../src/debugger/devtools_client/state', { './session': session })
    const loadStatus = proxyquire.noCallThru()
    loadStatus('../../../src/debugger/devtools_client/status', { './config': config })
    const collector = proxyquire('../../../src/debugger/devtools_client/snapshot/collector', { '../session': session })
    const redaction = proxyquire('../../../src/debugger/devtools_client/snapshot/redaction', { '../config': config })
    const processor = proxyquire('../../../src/debugger/devtools_client/snapshot/processor', {
      './redaction': redaction,
    })
    const snapshot = proxyquire('../../../src/debugger/devtools_client/snapshot', {
      '../session': session,
      './collector': collector,
      './processor': processor,
    })
    proxyquire('../../../src/debugger/devtools_client', {
      worker_threads: {
        ...workerThreads,
        workerData: { probeSamplerBuffer: sampledProbeIndexes.buffer, pauseDurationBuffer, shutdownPort },
      },
      './config': config,
      './session': session,
      './state': state,
      './snapshot': snapshot,
      './log': log,
      './send': send,
      './status': { ackEmitting, drain: drainStatuses },
      './breakpoints': { refreshBreakpoints, '@noCallThru': true },
      './remote_config': { '@noCallThru': true },
    })

    const onPausedCall = session.on.args.find(([event]) => event === 'Debugger.paused')
    assert(onPausedCall, 'onPaused call should be found')
    onPaused = onPausedCall[1]
  })

  it('finishes pending captures and uploads before acknowledging shutdown', async () => {
    const resumed = sinon.promise()
    const uploaded = sinon.promise()
    session.post.withArgs('Debugger.resume').returns(resumed)
    send.drain.returns(uploaded)
    const capture = onPaused(event)
    sinon.assert.calledOnceWithExactly(shutdownPort.once, 'message', sinon.match.func)
    const drain = shutdownPort.once.firstCall.args[1]()
    sinon.assert.notCalled(send.drain)
    resumed.resolve({})
    await capture
    await Promise.resolve()
    sinon.assert.calledOnce(send.drain)
    sinon.assert.calledOnce(drainStatuses)
    sinon.assert.notCalled(shutdownPort.postMessage)

    uploaded.resolve(undefined)
    await drain
    sinon.assert.calledOnceWithExactly(shutdownPort.postMessage, null)
  })

  /**
   * Attach a probe to the hit breakpoint and mark it as sampled for the next pause.
   *
   * @param {ReturnType<typeof genProcessedProbe>} probe - The probe to sample.
   * @param {number} [flags] - Flags to set on the sampled probe index.
   */
  function sampleProbe (probe, flags = 0) {
    state.breakpointToProbes.set(breakpointId, new Map([[probe.id, probe]]))
    state.samplingIndexToProbe.set(1, probe)
    Atomics.store(sampledProbeIndexes, 0, 1)
    Atomics.store(sampledProbeIndexes, 2, 1 | flags)
  }

  describe('pause duration telemetry', function () {
    let hrtime

    beforeEach(function () {
      hrtime = sinon.stub(process.hrtime, 'bigint').returns(1_000_000n)
      session.post.withArgs('Debugger.resume').callsFake(async () => {
        assertPauseDurations([])
        hrtime.returns(3_500_000n)
      })
      // Recording the duration only after sending would include the time spent processing the pause after resuming
      send.callsFake(() => { hrtime.returns(10_000_000n) })
    })

    afterEach(function () {
      hrtime.restore()
    })

    for (const kind of ['log', 'snapshot', 'capture expressions', 'condition error', 'removed probe']) {
      it(`should record milliseconds after resuming a ${kind}`, async function () {
        const probe = genProcessedProbe('probe-1')
        if (kind === 'snapshot') {
          probe.captureSnapshot = true
          probe.capture = { maxReferenceDepth: 0, maxCollectionSize: 100, maxFieldCount: 20, maxLength: 255 }
        } else if (kind === 'capture expressions') {
          probe.compiledCaptureExpressions = [{
            name: 'foo',
            expression: 'foo',
            limits: { maxReferenceDepth: 3, maxCollectionSize: 100, maxFieldCount: 20, maxLength: 255 },
          }]
          session.post.withArgs('Debugger.evaluateOnCallFrame', sinon.match({ expression: 'foo' }))
            .resolves({ result: { type: 'number', value: 42 } })
        } else if (kind === 'condition error') {
          probe.when = { dsl: 'foo.bar' }
        }
        if (kind !== 'removed probe') sampleProbe(probe, kind === 'condition error' ? CONDITION_ERROR_FLAG : 0)

        await onPaused({
          params: { ...event.params, callFrames: [{ ...event.params.callFrames[0], scopeChain: [] }] },
        })

        if (kind !== 'removed probe') sinon.assert.called(send)
        assertPauseDurations([2.5])
      })
    }

    it('should include the time waiting for the resume response', async function () {
      /** @type {(() => void) | undefined} */
      let completeResume
      const resumed = /** @type {Promise<void>} */ (new Promise((resolve) => { completeResume = resolve }))
      session.post.withArgs('Debugger.resume').returns(resumed)

      const paused = onPaused(event)
      assertPauseDurations([])
      hrtime.returns(6_000_000n)
      assert.ok(completeResume)
      completeResume()
      await paused

      assertPauseDurations([5])
    })

    it('should not record a completed pause if resume fails', async function () {
      const error = new Error('resume failed')
      session.post.withArgs('Debugger.resume').rejects(error)

      await assert.rejects(onPaused(event), error)

      assertPauseDurations([])
    })

    it('should record once when several probes share the pause', async function () {
      const probes = [genProcessedProbe('probe-1'), genProcessedProbe('probe-2')]
      state.breakpointToProbes.set(breakpointId, new Map(probes.map(probe => [probe.id, probe])))
      for (const [i, probe] of probes.entries()) {
        state.samplingIndexToProbe.set(i + 1, probe)
        Atomics.store(sampledProbeIndexes, i + 2, i + 1)
      }
      Atomics.store(sampledProbeIndexes, 0, probes.length)

      await onPaused(event)

      sinon.assert.calledTwice(send)
      assertPauseDurations([2.5])
    })

    /**
     * Drain the pause durations recorded by the worker and compare them with the expected ones.
     *
     * @param {number[]} expectedMs - The expected durations in milliseconds, in ascending order.
     */
    function assertPauseDurations (expectedMs) {
      /** @type {number[]} */
      const recordedMs = []
      pauseDurations.drain((durationMs, count) => {
        for (let i = 0; i < count; i++) recordedMs.push(durationMs)
      })
      assert.strictEqual(recordedMs.length, expectedMs.length, `Unexpected pause durations: ${recordedMs}`)
      for (const [i, durationMs] of recordedMs.entries()) {
        // The histogram reports durations with a relative accuracy of 1%
        assert.ok(Math.abs(durationMs - expectedMs[i]) <= expectedMs[i] * 0.01,
          `Expected ${durationMs} to be ~${expectedMs[i]} ms`)
      }
    }
  })

  it('should not fail if there is no probe for at the breakpoint', async function () {
    await onPaused(event)
    sinon.assert.calledOnceWithExactly(session.post, 'Debugger.resume')
    sinon.assert.notCalled(ackEmitting)
    sinon.assert.notCalled(send)
  })

  it('should throw if paused for an unknown reason', async function () {
    const unknownReasonEvent = {
      ...event,
      params: {
        ...event.params,
        reason: 'OOM',
      },
    }

    let thrown
    try {
      await onPaused(unknownReasonEvent)
    } catch (err) {
      thrown = err
    }

    assert(thrown instanceof Error)
    assert.strictEqual(thrown.name, 'Error')
    assert.strictEqual(thrown.message, 'Unexpected Debugger.paused reason: OOM')
    assert.ok('reason' in thrown)
    assert.strictEqual(thrown.reason, 'unexpected_pause_reason')
    sinon.assert.notCalled(session.post)
    sinon.assert.notCalled(ackEmitting)
    sinon.assert.notCalled(send)
  })

  it('should process only sampled probes for a breakpoint', async function () {
    const probe1 = genProcessedProbe('probe-1')
    const probe2 = genProcessedProbe('probe-2')

    state.breakpointToProbes.set(breakpointId, new Map([
      [probe1.id, probe1],
      [probe2.id, probe2],
    ]))
    state.samplingIndexToProbe.set(1, probe2)
    Atomics.store(sampledProbeIndexes, 0, 1)
    Atomics.store(sampledProbeIndexes, 2, 1)

    await onPaused(event)

    sinon.assert.calledWith(session.post.secondCall, 'Debugger.resume')
    sinon.assert.calledOnceWithExactly(ackEmitting, probe2)
    sinon.assert.calledOnce(send)
    assert.strictEqual(send.firstCall.args[0], 'probe 2')
    assert.strictEqual(send.firstCall.args[2], undefined)
  })

  it('should send log probe results as log events', async function () {
    const probe = genProcessedProbe('probe-1')
    sampleProbe(probe)

    await onPaused(event)

    sinon.assert.calledOnce(send)
    const [, , , , , eventType, incompleteReasons] = send.firstCall.args
    assert.strictEqual(eventType, EVENT_TYPE.LOG)
    assert.strictEqual(incompleteReasons, 0)
  })

  describe('redacted template segments', function () {
    const redactionError = {
      expr: 'secret',
      message: "Could not evaluate the expression because 'secret' was redacted",
    }

    /**
     * @param {unknown[]} templateResult - The evaluated template segments returned by the paused thread.
     */
    function sampleTemplatedProbe (templateResult) {
      const probe = genProcessedProbe('probe-1')
      probe.templateRequiresEvaluation = true
      probe.template = '["template"]'
      probe.templateRedactionErrors = [redactionError]
      sampleProbe(probe)

      session.post = sinon.stub().callsFake((method) => {
        if (method === 'Debugger.evaluateOnCallFrame') {
          return Promise.resolve({ result: { value: [{}, templateResult] } })
        }
        return Promise.resolve({})
      })

      return probe
    }

    it('should report their evaluation errors', async function () {
      sampleTemplatedProbe(['secret: ', '{redacted}'])

      await onPaused(event)

      sinon.assert.calledOnce(send)
      assert.strictEqual(send.firstCall.args[0], 'secret: {redacted}')
      assert.deepStrictEqual(send.firstCall.args[3].evaluationErrors, [redactionError])
    })

    it('should report their evaluation errors after those of the evaluated segments', async function () {
      const runtimeError = { expr: 'foo', message: 'ReferenceError: foo is not defined' }
      const probe = sampleTemplatedProbe(['secret: ', '{redacted}', ', foo: ', runtimeError])

      await onPaused(event)
      sampleProbe(probe)
      await onPaused(event)

      sinon.assert.calledTwice(send)
      for (const { args } of send.getCalls()) {
        assert.strictEqual(args[0], 'secret: {redacted}, foo: {ReferenceError: foo is not defined}')
        assert.deepStrictEqual(args[3].evaluationErrors, [runtimeError, redactionError])
      }
    })
  })

  it('should send snapshot probe results as snapshot events with the enforced capture limits', async function () {
    const probe = genProcessedProbe('probe-1')
    probe.captureSnapshot = true
    probe.capture = { maxReferenceDepth: 0, maxCollectionSize: 100, maxFieldCount: 20, maxLength: 255 }
    sampleProbe(probe)

    session.post = sinon.stub().callsFake((method, params) => {
      if (method === 'Debugger.evaluateOnCallFrame') return Promise.resolve({ result: { value: [{}] } })
      if (method === 'Runtime.getProperties' && params.objectId === 'scope-object-id') {
        return Promise.resolve({
          result: [{ name: 'obj', value: { type: 'object', className: 'Object', objectId: 'nested-object-id' } }],
        })
      }
      return Promise.resolve({})
    })
    const eventWithScope = {
      params: {
        ...event.params,
        callFrames: [{
          ...event.params.callFrames[0],
          scopeChain: [{ type: 'local', object: { objectId: 'scope-object-id' } }],
        }],
      },
    }

    await onPaused(eventWithScope)

    sinon.assert.calledOnce(send)
    const [, , , snapshot, , eventType, incompleteReasons] = send.firstCall.args
    assert.deepStrictEqual(snapshot.captures, {
      lines: { 1: { locals: { obj: { type: 'Object', notCapturedReason: 'depth' } } } },
    })
    assert.strictEqual(eventType, EVENT_TYPE.SNAPSHOT)
    assert.strictEqual(incompleteReasons, INCOMPLETE_REASON.DEPTH)
    sinon.assert.notCalled(refreshBreakpoints)
  })

  it('should record a runtime error when the snapshot cannot be collected', async function () {
    const probe = genProcessedProbe('probe-1')
    probe.captureSnapshot = true
    probe.capture = { maxReferenceDepth: 3, maxCollectionSize: 100, maxFieldCount: 20, maxLength: 255 }
    sampleProbe(probe)

    session.post = sinon.stub().callsFake((method) => {
      if (method === 'Debugger.evaluateOnCallFrame') return Promise.resolve({ result: { value: [{}] } })
      if (method === 'Runtime.getProperties') return Promise.reject(new Error('boom'))
      return Promise.resolve({})
    })
    const eventWithScope = {
      params: {
        ...event.params,
        callFrames: [{
          ...event.params.callFrames[0],
          scopeChain: [{ type: 'local', object: { objectId: 'scope-object-id' } }],
        }],
      },
    }

    await onPaused(eventWithScope)

    sinon.assert.calledOnce(send)
    const [, , , snapshot, , eventType, incompleteReasons] = send.firstCall.args
    assert.strictEqual(snapshot.evaluationErrors.length, 1)
    assert.strictEqual(eventType, EVENT_TYPE.SNAPSHOT)
    assert.strictEqual(incompleteReasons, INCOMPLETE_REASON.RUNTIME_ERROR)
    assert.strictEqual(probe.captureSnapshot, false, 'should disable future snapshots for the probe')
    sinon.assert.calledOnceWithExactly(refreshBreakpoints, [probe])
  })

  it('should refresh every breakpoint whose probes stopped capturing', async function () {
    const probe1 = genProcessedProbe('probe-1')
    const probe2 = genProcessedProbe('probe-2')
    // V8 refuses a second breakpoint at a location that already has one, and probes asking for the same location are
    // merged into a single breakpoint anyway. Two breakpoints are therefore only hit in the same pause when they
    // asked for slightly different locations that snapped to the same one, so probe-2 asks for the next line.
    probe2.location.lines = ['2']
    for (const probe of [probe1, probe2]) {
      probe.captureSnapshot = true
      probe.capture = { maxReferenceDepth: 3, maxCollectionSize: 100, maxFieldCount: 20, maxLength: 255 }
    }

    const otherBreakpointId = 'other-breakpoint-id'
    state.breakpointToProbes.set(breakpointId, new Map([[probe1.id, probe1]]))
    state.breakpointToProbes.set(otherBreakpointId, new Map([[probe2.id, probe2]]))
    state.samplingIndexToProbe.set(1, probe1)
    state.samplingIndexToProbe.set(2, probe2)
    Atomics.store(sampledProbeIndexes, 0, 2)
    Atomics.store(sampledProbeIndexes, 2, 1)
    Atomics.store(sampledProbeIndexes, 3, 2)

    session.post = sinon.stub().callsFake((method) => {
      if (method === 'Debugger.evaluateOnCallFrame') return Promise.resolve({ result: { value: [{}] } })
      if (method === 'Runtime.getProperties') return Promise.reject(new Error('boom'))
      return Promise.resolve({})
    })
    const eventWithScope = {
      params: {
        ...event.params,
        hitBreakpoints: [breakpointId, otherBreakpointId],
        callFrames: [{
          ...event.params.callFrames[0],
          scopeChain: [{ type: 'local', object: { objectId: 'scope-object-id' } }],
        }],
      },
    }

    await onPaused(eventWithScope)

    assert.strictEqual(probe1.captureSnapshot, false)
    assert.strictEqual(probe2.captureSnapshot, false)
    sinon.assert.calledOnceWithExactly(refreshBreakpoints, [probe1, probe2])
  })

  it('should log errors from refreshing the breakpoints after disabling the snapshot', async function () {
    const probe = genProcessedProbe('probe-1')
    probe.captureSnapshot = true
    probe.capture = { maxReferenceDepth: 3, maxCollectionSize: 100, maxFieldCount: 20, maxLength: 255 }
    sampleProbe(probe)

    session.post = sinon.stub().callsFake((method) => {
      if (method === 'Debugger.evaluateOnCallFrame') return Promise.resolve({ result: { value: [{}] } })
      if (method === 'Runtime.getProperties') return Promise.reject(new Error('boom'))
      return Promise.resolve({})
    })
    const cause = new Error('inspector failure')
    refreshBreakpoints.rejects(cause)
    const eventWithScope = {
      params: {
        ...event.params,
        callFrames: [{
          ...event.params.callFrames[0],
          scopeChain: [{ type: 'local', object: { objectId: 'scope-object-id' } }],
        }],
      },
    }

    await onPaused(eventWithScope)
    await setImmediatePromise() // The refresh is not awaited by the pause handler

    sinon.assert.calledOnce(send)
    const logError = /** @type {sinon.SinonSpy} */ (/** @type {{ error: sinon.SinonSpy }} */ (log).error)
    sinon.assert.calledOnce(logError)
    const [message, loggedError] = logError.firstCall.args
    // The message is only built if the log is actually emitted, so the logger receives a callback, not a string
    assert.strictEqual(typeof message, 'function')
    assert.strictEqual(
      message(),
      '[debugger:devtools_client] Error refreshing breakpoints after disabling capture for probes: probe-1'
    )
    assert.strictEqual(loggedError, cause)
  })

  it('should not record a runtime error when the large object safety threshold disables the snapshot',
    async function () {
      const probe = genProcessedProbe('probe-1')
      probe.captureSnapshot = true
      probe.capture = { maxReferenceDepth: 3, maxCollectionSize: 100, maxFieldCount: 20, maxLength: 255 }
      sampleProbe(probe)

      const hugeObjectProperties = Array.from({ length: LARGE_OBJECT_SKIP_THRESHOLD + 1 }, (_, i) => ({
        name: `property${i}`, value: { type: 'number', value: i }, enumerable: true,
      }))
      session.post = sinon.stub().callsFake((method, params) => {
        if (method === 'Debugger.evaluateOnCallFrame') return Promise.resolve({ result: { value: [{}] } })
        if (method === 'Runtime.getProperties') {
          return Promise.resolve(params.objectId === 'scope-object-id'
            ? {
                result: [{
                  name: 'huge',
                  value: { type: 'object', className: 'Object', description: 'Object', objectId: 'huge-object-id' },
                  enumerable: true,
                }],
              }
            : { result: hugeObjectProperties })
        }
        return Promise.resolve({})
      })
      const eventWithScope = {
        params: {
          ...event.params,
          callFrames: [{
            ...event.params.callFrames[0],
            scopeChain: [{ type: 'local', object: { objectId: 'scope-object-id' } }],
          }],
        },
      }

      await onPaused(eventWithScope)

      sinon.assert.calledOnce(send)
      const [, , , snapshot, , eventType, incompleteReasons] = send.firstCall.args
      assert.strictEqual(snapshot.captures.lines[1].locals.huge.notCapturedReason, 'fieldCount')
      assert.strictEqual(snapshot.evaluationErrors.length, 1, 'should tell the user why future captures are skipped')
      assert.strictEqual(eventType, EVENT_TYPE.SNAPSHOT)
      assert.strictEqual(incompleteReasons, INCOMPLETE_REASON.FIELD_COUNT, 'should not count it as a runtime error')
      assert.strictEqual(probe.captureSnapshot, false, 'should disable future snapshots for the probe')
      sinon.assert.calledOnceWithExactly(refreshBreakpoints, [probe])
    })

  it('should send capture expression results as snapshot events', async function () {
    const probe = genProcessedProbe('probe-1')
    probe.compiledCaptureExpressions = [{
      name: 'foo',
      expression: 'foo',
      limits: { maxReferenceDepth: 3, maxCollectionSize: 100, maxFieldCount: 20, maxLength: 255 },
    }]
    sampleProbe(probe)

    session.post = sinon.stub().callsFake((method, params) => {
      if (method === 'Debugger.evaluateOnCallFrame') {
        return params.expression === 'foo'
          ? Promise.resolve({ result: { type: 'string', value: 'x'.repeat(300) } })
          : Promise.resolve({ result: { value: [{}] } })
      }
      return Promise.resolve({})
    })

    await onPaused(event)

    sinon.assert.calledOnce(send)
    const [, , , snapshot, , eventType, incompleteReasons] = send.firstCall.args
    assert.deepStrictEqual(snapshot.captures.lines[1].captureExpressions.foo, {
      type: 'string', value: 'x'.repeat(255), truncated: true, size: 300,
    })
    assert.strictEqual(eventType, EVENT_TYPE.SNAPSHOT)
    assert.strictEqual(incompleteReasons, INCOMPLETE_REASON.STRING_LENGTH)
  })

  it('should record a runtime error when a capture expression fails to evaluate', async function () {
    const probe = genProcessedProbe('probe-1')
    probe.compiledCaptureExpressions = [{
      name: 'foo',
      expression: 'foo',
      limits: { maxReferenceDepth: 3, maxCollectionSize: 100, maxFieldCount: 20, maxLength: 255 },
    }]
    sampleProbe(probe)

    session.post = sinon.stub().callsFake((method, params) => {
      if (method === 'Debugger.evaluateOnCallFrame') {
        return params.expression === 'foo'
          ? Promise.resolve({
            result: { type: 'object', subtype: 'error' },
            exceptionDetails: { exception: { description: 'ReferenceError: foo is not defined' } },
          })
          : Promise.resolve({ result: { value: [{}] } })
      }
      return Promise.resolve({})
    })

    await onPaused(event)

    sinon.assert.calledOnce(send)
    const [, , , snapshot, , eventType, incompleteReasons] = send.firstCall.args
    assert.deepStrictEqual(snapshot.evaluationErrors, [{ expr: 'foo', message: 'ReferenceError: foo is not defined' }])
    assert.strictEqual(eventType, EVENT_TYPE.SNAPSHOT)
    assert.strictEqual(incompleteReasons, INCOMPLETE_REASON.RUNTIME_ERROR)
  })

  it('should disable capture expressions and refresh the breakpoint when they cannot be evaluated at all',
    async function () {
      const probe = genProcessedProbe('probe-1')
      probe.compiledCaptureExpressions = [{
        name: 'foo',
        expression: 'foo',
        limits: { maxReferenceDepth: 3, maxCollectionSize: 100, maxFieldCount: 20, maxLength: 255 },
      }]
      sampleProbe(probe)

      session.post = sinon.stub().callsFake((method, params) => {
        if (method === 'Debugger.evaluateOnCallFrame') {
          return params.expression === 'foo'
            ? Promise.reject(new Error('boom'))
            : Promise.resolve({ result: { value: [{}] } })
        }
        return Promise.resolve({})
      })

      await onPaused(event)

      sinon.assert.calledOnce(send)
      const [, , , snapshot, , eventType, incompleteReasons] = send.firstCall.args
      assert.strictEqual(snapshot.evaluationErrors.length, 1)
      assert.strictEqual(eventType, EVENT_TYPE.SNAPSHOT)
      assert.strictEqual(incompleteReasons, INCOMPLETE_REASON.RUNTIME_ERROR)
      assert.strictEqual(probe.compiledCaptureExpressions, undefined, 'should disable future captures for the probe')
      sinon.assert.calledOnceWithExactly(refreshBreakpoints, [probe])
    })

  describe('condition errors', function () {
    const takeConditionErrorExpression = 'globalThis[Symbol.for("dd-trace")]?.' +
      '[Symbol.for("dd-trace.debugger.probeSampler")]?.takeConditionError("probe-1")'

    it('should report the condition error instead of a probe result', async function () {
      const probe = genProcessedProbe('probe-1')
      probe.captureSnapshot = true
      probe.capture = { maxReferenceDepth: 3, maxCollectionSize: 100, maxFieldCount: 20, maxLength: 255 }
      probe.when = { dsl: 'foo.bar == 42', json: {} }
      probe.condition = 'foo.bar === 42'
      sampleProbe(probe, CONDITION_ERROR_FLAG)

      session.post = sinon.stub().callsFake((method, params) => {
        if (method === 'Debugger.evaluateOnCallFrame') {
          assert.strictEqual(params.expression.slice(-takeConditionErrorExpression.length - 2),
            `,${takeConditionErrorExpression}]`)
          return Promise.resolve({ result: { value: [{}, 'TypeError: boom'] } })
        }
        return Promise.resolve({})
      })

      await onPaused(event)

      sinon.assert.calledWith(session.post.secondCall, 'Debugger.resume')
      sinon.assert.neverCalledWith(session.post, 'Runtime.getProperties')
      sinon.assert.calledOnceWithExactly(ackEmitting, probe)
      sinon.assert.calledOnce(send)
      const [message, , , snapshot, , eventType, incompleteReasons] = send.firstCall.args
      assert.strictEqual(message, 'TypeError: boom')
      assert.deepStrictEqual(snapshot.evaluationErrors, [{ expr: 'foo.bar == 42', message: 'TypeError: boom' }])
      assert.strictEqual(snapshot.captures, undefined)
      assert.strictEqual(eventType, EVENT_TYPE.SNAPSHOT)
      assert.strictEqual(incompleteReasons, 0)
    })

    it('should report a generic message if the recorded error is no longer available', async function () {
      const probe = genProcessedProbe('probe-1')
      probe.when = { dsl: 'foo.bar == 42', json: {} }
      probe.condition = 'foo.bar === 42'
      sampleProbe(probe, CONDITION_ERROR_FLAG)

      session.post = sinon.stub().callsFake((method) => {
        if (method === 'Debugger.evaluateOnCallFrame') return Promise.resolve({ result: { value: [{}, undefined] } })
        return Promise.resolve({})
      })

      await onPaused(event)

      sinon.assert.calledOnce(send)
      const [message, , , snapshot, , eventType] = send.firstCall.args
      assert.strictEqual(message, 'Unknown evaluation error')
      assert.deepStrictEqual(snapshot.evaluationErrors, [
        { expr: 'foo.bar == 42', message: 'Unknown evaluation error' },
      ])
      assert.strictEqual(eventType, EVENT_TYPE.LOG)
    })

    it('should report condition errors alongside results of other probes at the same location', async function () {
      const erroring = genProcessedProbe('probe-1')
      erroring.when = { dsl: 'foo.bar == 42', json: {} }
      erroring.condition = 'foo.bar === 42'
      const templated = genProcessedProbe('probe-2')
      templated.templateRequiresEvaluation = true
      templated.template = '["hello ", foo]'

      state.breakpointToProbes.set(breakpointId, new Map([[erroring.id, erroring], [templated.id, templated]]))
      state.samplingIndexToProbe.set(1, erroring)
      state.samplingIndexToProbe.set(2, templated)
      Atomics.store(sampledProbeIndexes, 0, 2)
      Atomics.store(sampledProbeIndexes, 2, 2)
      Atomics.store(sampledProbeIndexes, 3, 1 | CONDITION_ERROR_FLAG)

      session.post = sinon.stub().callsFake((method, params) => {
        if (method === 'Debugger.evaluateOnCallFrame') {
          // Frame expressions are evaluated in sampling order: the template first, then the condition error
          const expectedSuffix = `,${templated.template},${takeConditionErrorExpression}]`
          assert.strictEqual(params.expression.slice(-expectedSuffix.length), expectedSuffix)
          return Promise.resolve({ result: { value: [{}, ['hello ', 'world'], 'TypeError: boom'] } })
        }
        return Promise.resolve({})
      })

      await onPaused(event)

      sinon.assert.calledTwice(send)
      assert.strictEqual(send.firstCall.args[0], 'hello world')
      assert.strictEqual(send.firstCall.args[3].evaluationErrors, undefined)
      assert.strictEqual(send.secondCall.args[0], 'TypeError: boom')
      assert.deepStrictEqual(send.secondCall.args[3].evaluationErrors, [
        { expr: 'foo.bar == 42', message: 'TypeError: boom' },
      ])
    })

    it('should not evaluate capture expressions for probes with condition errors', async function () {
      const limits = { maxReferenceDepth: 3, maxCollectionSize: 100, maxFieldCount: 20, maxLength: 255 }
      const erroring = genProcessedProbe('probe-1')
      erroring.when = { dsl: 'foo.bar == 42', json: {} }
      erroring.condition = 'foo.bar === 42'
      erroring.compiledCaptureExpressions = [{ name: 'unsafe', expression: 'unsafe()', limits }]
      const captured = genProcessedProbe('probe-2')
      captured.compiledCaptureExpressions = [{ name: 'foo', expression: 'foo', limits }]

      state.breakpointToProbes.set(breakpointId, new Map([[erroring.id, erroring], [captured.id, captured]]))
      state.samplingIndexToProbe.set(1, erroring)
      state.samplingIndexToProbe.set(2, captured)
      Atomics.store(sampledProbeIndexes, 0, 2)
      Atomics.store(sampledProbeIndexes, 2, 1 | CONDITION_ERROR_FLAG)
      Atomics.store(sampledProbeIndexes, 3, 2)

      const evaluatedCaptureExpressions = []
      session.post = sinon.stub().callsFake((method, params) => {
        if (method === 'Debugger.evaluateOnCallFrame') {
          if (params.expression === 'unsafe()' || params.expression === 'foo') {
            evaluatedCaptureExpressions.push(params.expression)
            return Promise.resolve({ result: { type: 'number', value: 42, description: '42' } })
          }
          assert.strictEqual(params.expression.slice(-takeConditionErrorExpression.length - 2),
            `,${takeConditionErrorExpression}]`)
          return Promise.resolve({ result: { value: [{}, 'TypeError: boom'] } })
        }
        return Promise.resolve({})
      })

      await onPaused(event)

      assert.deepStrictEqual(evaluatedCaptureExpressions, ['foo'])
      sinon.assert.calledTwice(send)
      assert.deepStrictEqual(send.firstCall.args[3].evaluationErrors, [
        { expr: 'foo.bar == 42', message: 'TypeError: boom' },
      ])
      assert.deepStrictEqual(send.secondCall.args[3].captures.lines[1].captureExpressions.foo, {
        type: 'number', value: '42',
      })
    })
  })

  describe('evaluation time budget', function () {
    const evaluationTimedOutExpression = 'globalThis[Symbol.for("dd-trace")]?.' +
      '[Symbol.for("dd-trace.debugger.probeSampler")]?.evaluationTimedOut("probe-1")'
    /** @type {sinon.SinonStub} */
    let hrtime

    beforeEach(function () {
      hrtime = sinon.stub(process.hrtime, 'bigint').returns(0n)
    })

    afterEach(function () {
      hrtime.restore()
    })

    it('should not report templates evaluated within the budget', async function () {
      const probe = genProcessedProbe('probe-1')
      probe.templateRequiresEvaluation = true
      probe.template = '["hello ", foo]'
      sampleProbe(probe)

      session.post = sinon.stub().callsFake((method) => {
        if (method === 'Debugger.evaluateOnCallFrame') {
          hrtime.returns(10_000_000n) // exactly the 10ms budget
          return Promise.resolve({ result: { value: [{}, ['hello ', 'world']] } })
        }
        return Promise.resolve({})
      })

      await onPaused(event)

      sinon.assert.calledOnce(send)
      assert.strictEqual(send.firstCall.args[0], 'hello world')
      assert.strictEqual(send.firstCall.args[3].evaluationErrors, undefined)
      sinon.assert.neverCalledWith(session.post, 'Runtime.evaluate')
    })

    it('should report templates that exceed the budget and throttle the probe', async function () {
      const probe = genProcessedProbe('probe-1')
      probe.templateRequiresEvaluation = true
      probe.template = '["hello ", foo]'
      sampleProbe(probe)

      session.post = sinon.stub().callsFake((method) => {
        if (method === 'Debugger.evaluateOnCallFrame') {
          hrtime.returns(10_000_001n)
          return Promise.resolve({ result: { value: [{}, ['hello ', 'world']] } })
        }
        return Promise.resolve({})
      })

      await onPaused(event)

      sinon.assert.calledOnce(send)
      const [message, , , snapshot, , , incompleteReasons] = send.firstCall.args
      assert.strictEqual(message, 'hello world', 'should still report the result')
      assert.deepStrictEqual(snapshot.evaluationErrors, [
        { expr: '', message: 'Template evaluation exceeded its time budget of 10ms' },
      ])
      assert.strictEqual(incompleteReasons, 0)
      sinon.assert.calledWith(session.post, 'Runtime.evaluate', { expression: evaluationTimedOutExpression })
      assert.ok(
        session.post.withArgs('Runtime.evaluate').firstCall.calledAfter(
          session.post.withArgs('Debugger.resume').firstCall
        ),
        'should throttle after resuming the application'
      )
      assert.ok(
        session.post.withArgs('Runtime.evaluate').firstCall.calledBefore(send.firstCall),
        'should throttle before processing the result'
      )
    })

    it('should not attribute a slow evaluation to probes without templates', async function () {
      const probe = genProcessedProbe('probe-1')
      sampleProbe(probe)

      session.post = sinon.stub().callsFake((method) => {
        if (method === 'Debugger.evaluateOnCallFrame') {
          hrtime.returns(10_000_001n)
          return Promise.resolve({ result: { value: [{}] } })
        }
        return Promise.resolve({})
      })

      await onPaused(event)

      sinon.assert.calledOnce(send)
      assert.strictEqual(send.firstCall.args[3].evaluationErrors, undefined)
      sinon.assert.neverCalledWith(session.post, 'Runtime.evaluate')
    })

    it('should report capture expressions that exceed the budget and throttle the probe', async function () {
      const probe = genProcessedProbe('probe-1')
      probe.compiledCaptureExpressions = [{
        name: 'foo',
        expression: 'foo',
        limits: { maxReferenceDepth: 3, maxCollectionSize: 100, maxFieldCount: 20, maxLength: 255 },
      }]
      sampleProbe(probe)

      session.post = sinon.stub().callsFake((method, params) => {
        if (method === 'Debugger.evaluateOnCallFrame') {
          if (params.expression === 'foo') {
            hrtime.returns(10_000_001n)
            return Promise.resolve({ result: { type: 'string', value: 'bar' } })
          }
          return Promise.resolve({ result: { value: [{}] } })
        }
        return Promise.resolve({})
      })

      await onPaused(event)

      sinon.assert.calledOnce(send)
      const [, , , snapshot, , , incompleteReasons] = send.firstCall.args
      assert.deepStrictEqual(snapshot.captures.lines[1].captureExpressions.foo, { type: 'string', value: 'bar' })
      assert.deepStrictEqual(snapshot.evaluationErrors, [
        { expr: 'foo', message: 'Expression evaluation exceeded its time budget of 10ms' },
      ])
      assert.strictEqual(incompleteReasons, 0)
      sinon.assert.calledWith(session.post, 'Runtime.evaluate', { expression: evaluationTimedOutExpression })
      assert.ok(
        session.post.withArgs('Runtime.evaluate').firstCall.calledAfter(
          session.post.withArgs('Debugger.resume').firstCall
        ),
        'should throttle after resuming the application'
      )
      assert.ok(
        session.post.withArgs('Runtime.evaluate').firstCall.calledBefore(send.firstCall),
        'should throttle before processing the result'
      )
    })

    it('should log if throttling the probe fails', async function () {
      const probe = genProcessedProbe('probe-1')
      probe.templateRequiresEvaluation = true
      probe.template = '["hello"]'
      sampleProbe(probe)

      const error = new Error('boom')
      session.post = sinon.stub().callsFake((method) => {
        if (method === 'Debugger.evaluateOnCallFrame') {
          hrtime.returns(10_000_001n)
          return Promise.resolve({ result: { value: [{}, ['hello']] } })
        }
        if (method === 'Runtime.evaluate') return Promise.reject(error)
        return Promise.resolve({})
      })

      await onPaused(event)
      await new Promise((resolve) => setImmediate(resolve))

      sinon.assert.calledWith(log.error, '[debugger:devtools_client] Error throttling probe %s', 'probe-1', error)
    })
  })

  it('should log sampler overflow', async function () {
    state.breakpointToProbes.set(breakpointId, new Map())
    Atomics.store(sampledProbeIndexes, 1, 1)

    await onPaused(event)

    sinon.assert.calledWith(log.error,
      '[debugger:devtools_client] Too many probes sampled at the same breakpoint location; skipping excess probes')
    sinon.assert.calledOnceWithExactly(session.post, 'Debugger.resume')
    sinon.assert.notCalled(ackEmitting)
    sinon.assert.notCalled(send)
  })

  it('should not read past the sampled probe buffer when more probes are sampled than it can hold', async function () {
    const probesAtLocation = new Map()
    const sampler = getSampler()
    for (let i = 0; i <= MAX_SAMPLED_PROBES_PER_PAUSE; i++) {
      const probe = genProcessedProbe(`probe-${i}`)
      probesAtLocation.set(probe.id, probe)
      state.samplingIndexToProbe.set(i, probe)
      sampler.makeSampleDecision(i, probe.id, 0n, false)
    }
    state.breakpointToProbes.set(breakpointId, probesAtLocation)

    await onPaused(event)

    sinon.assert.calledWith(log.error,
      '[debugger:devtools_client] Too many probes sampled at the same breakpoint location; skipping excess probes')
    sinon.assert.calledWith(session.post.secondCall, 'Debugger.resume')
    sinon.assert.callCount(ackEmitting, MAX_SAMPLED_PROBES_PER_PAUSE)
    sinon.assert.callCount(send, MAX_SAMPLED_PROBES_PER_PAUSE)
  })

  it('should log if a sampled probe index is unknown', async function () {
    state.breakpointToProbes.set(breakpointId, new Map())
    Atomics.store(sampledProbeIndexes, 0, 1)
    Atomics.store(sampledProbeIndexes, 2, 42)

    await onPaused(event)

    sinon.assert.calledWith(log.error, '[debugger:devtools_client] No probe found for sampled probe index %d', 42)
    sinon.assert.calledOnceWithExactly(session.post, 'Debugger.resume')
    sinon.assert.notCalled(ackEmitting)
    sinon.assert.notCalled(send)
  })

  it('should log if a sampled probe is not attached to the hit breakpoint', async function () {
    const probe = genProcessedProbe('probe-1')

    state.breakpointToProbes.set(breakpointId, new Map())
    state.samplingIndexToProbe.set(1, probe)
    Atomics.store(sampledProbeIndexes, 0, 1)
    Atomics.store(sampledProbeIndexes, 2, 1)

    await onPaused(event)

    sinon.assert.calledWith(log.error,
      '[debugger:devtools_client] Sampled probe %s was not found at breakpoint %s', 'probe-1', breakpointId)
    sinon.assert.calledOnceWithExactly(session.post, 'Debugger.resume')
    sinon.assert.notCalled(ackEmitting)
    sinon.assert.notCalled(send)
  })
})

/**
 * Generate a processed probe fixture for pause-handler tests.
 *
 * @param {string} id - The probe id.
 */
function genProcessedProbe (id) {
  return {
    id,
    version: 1,
    location: { file: path, lines: ['1'] },
    templateRequiresEvaluation: false,
    template: id.replace('-', ' '),
    captureSnapshot: false,
  }
}

/**
 * Get the installed runtime probe sampler for tests.
 */
function getSampler () {
  return /** @type {{ makeSampleDecision: Function }} */ (
    globalThis[Symbol.for('dd-trace')][Symbol.for('dd-trace.debugger.probeSampler')]
  )
}
