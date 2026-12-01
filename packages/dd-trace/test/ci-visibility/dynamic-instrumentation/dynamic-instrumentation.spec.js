'use strict'

const assert = require('node:assert/strict')
const { fork } = require('node:child_process')
const { EventEmitter, once } = require('node:events')
const path = require('node:path')
const { setImmediate: setImmediatePromise } = require('node:timers/promises')

const { describe, it, afterEach } = require('mocha')
const proxyquire = require('proxyquire').noCallThru().noPreserveCache()
const sinon = require('sinon')

require('../../../../dd-trace/test/setup/core')

describe('test visibility with dynamic instrumentation', () => {
  // Dynamic Instrumentation - Test Visibility not currently supported for windows
  if (process.platform === 'win32') {
    return
  }
  let childProcess

  afterEach(() => {
    if (childProcess) {
      childProcess.kill()
    }
  })

  it('can grab local variables', (done) => {
    childProcess = fork(path.join(__dirname, 'target-app', 'test-visibility-dynamic-instrumentation-script.js'))

    childProcess.on('message', ({ snapshot, probeId }) => {
      if (!snapshot) return

      const { language, stack, probe, captures } = snapshot
      assert.ok(probeId)
      assert.ok(probe)
      assert.ok(stack)
      assert.strictEqual(language, 'javascript')
      assert.strictEqual(probe.version, 0)

      assert.deepStrictEqual(captures, {
        lines: {
          10: {
            locals: {
              a: { type: 'number', value: '1' },
              b: { type: 'number', value: '2' },
              localVar: { type: 'number', value: '1' },
              users: { type: 'Array' },
              metadata: { type: 'Object' },
            },
          },
        },
      })

      done()
    })
  })

  it('omits empty capture containers from captured values', (done) => {
    childProcess = fork(path.join(__dirname, 'target-app', 'test-visibility-dynamic-instrumentation-script.js'))

    childProcess.on('message', ({ snapshot }) => {
      if (!snapshot) return

      const users = snapshot.captures.lines[10].locals.users
      assert.strictEqual(users.type, 'Array')
      assert.strictEqual('elements' in users, false)
      const metadata = snapshot.captures.lines[10].locals.metadata
      assert.strictEqual(metadata.type, 'Object')
      assert.strictEqual('fields' in metadata, false)
      assert.doesNotMatch(JSON.stringify(snapshot), /"elements":\[\]/)
      assert.doesNotMatch(JSON.stringify(snapshot), /"elements":null/)
      assert.doesNotMatch(JSON.stringify(snapshot), /"fields":\{\}/)
      assert.doesNotMatch(JSON.stringify(snapshot), /"fields":null/)

      done()
    })
  })

  it('recursively omits empty capture containers without skipping name collisions', async () => {
    const breakpointSetChannel = new EventEmitter()
    const breakpointHitChannel = new EventEmitter()
    const breakpointRemoveChannel = new EventEmitter()
    const postedBreakpointHits = []
    const session = new EventEmitter()
    const localState = {
      emptyObject: { type: 'Object', fields: {} },
      emptyArray: { type: 'Array', elements: [] },
      emptySet: { type: 'Set', elements: [] },
      emptyMap: { type: 'Map', entries: [] },
      nullFields: { type: 'Object', fields: null },
      nullElements: { type: 'Array', elements: null },
      nullEntries: { type: 'Map', entries: null },
      nestedObject: {
        type: 'Object',
        fields: {
          child: { type: 'Object', fields: {} },
          arrayChild: {
            type: 'Array',
            elements: [
              { type: 'Object', fields: {} },
            ],
          },
        },
      },
      elements: { type: 'Array', elements: [] },
      entries: { type: 'Map', entries: [] },
      fields: { type: 'Object', fields: {} },
      propertyCollision: {
        type: 'Object',
        fields: {
          elements: { type: 'Array', elements: [] },
          entries: { type: 'Map', entries: [] },
          fields: { type: 'Object', fields: {} },
        },
      },
      nonEmptyObject: {
        type: 'Object',
        fields: {
          value: { type: 'number', value: '1' },
          emptyNested: { type: 'Object', fields: {} },
        },
      },
      nonEmptyArray: {
        type: 'Array',
        elements: [
          { type: 'number', value: '1' },
          { type: 'Object', fields: {} },
        ],
      },
      nonEmptyMap: {
        type: 'Map',
        entries: [
          [
            { type: 'string', value: 'key' },
            { type: 'Object', fields: {} },
          ],
        ],
      },
      metadata: {
        type: 'Object',
        fields: {},
        notCapturedReason: 'fieldCount',
        size: 100,
      },
    }
    session.post = sinon.stub()
    session.post.withArgs('Debugger.enable').resolves()
    session.post.withArgs('Debugger.setBreakpoint').resolves({ breakpointId: 'breakpoint-id' })
    session.post.withArgs('Debugger.resume').resolves()
    breakpointSetChannel.postMessage = sinon.stub()
    breakpointHitChannel.postMessage = (message) => {
      postedBreakpointHits.push(message)
    }
    breakpointRemoveChannel.postMessage = sinon.stub()

    proxyquire('../../../src/ci-visibility/dynamic-instrumentation/worker', {
      worker_threads: {
        workerData: {
          config: {},
          breakpointSetChannel,
          breakpointHitChannel,
          breakpointRemoveChannel,
        },
      },
      crypto: {
        randomUUID: () => 'snapshot-id',
      },
      '../../../debugger/devtools_client/session': session,
      '../../../debugger/devtools_client/source-maps': {
        getGeneratedPosition: sinon.stub(),
      },
      '../../../debugger/devtools_client/snapshot': {
        getLocalStateForCallFrame: () => ({
          processLocalState: () => localState,
        }),
      },
      '../../../debugger/devtools_client/snapshot/constants': {
        DEFAULT_MAX_REFERENCE_DEPTH: 1,
        DEFAULT_MAX_COLLECTION_SIZE: 1,
        DEFAULT_MAX_FIELD_COUNT: 1,
        DEFAULT_MAX_LENGTH: 1,
      },
      '../../../debugger/devtools_client/state': {
        findScriptFromPartialPath: () => ({ url: 'file.js', scriptId: 'script-id' }),
        getStackFromCallFrames: () => [{ fileName: 'file.js' }],
      },
      '../../../log': {
        error: () => {},
        warn: () => {},
      },
    })

    breakpointSetChannel.emit('message', { id: 'probe-id', file: 'file.js', line: 10 })
    await setImmediatePromise()

    session.emit('Debugger.paused', {
      params: {
        hitBreakpoints: ['breakpoint-id'],
        callFrames: [{ callFrameId: 'call-frame-id' }],
      },
    })
    await setImmediatePromise()

    assert.deepStrictEqual(postedBreakpointHits[0].snapshot.captures.lines[10].locals, {
      emptyObject: { type: 'Object' },
      emptyArray: { type: 'Array' },
      emptySet: { type: 'Set' },
      emptyMap: { type: 'Map' },
      nullFields: { type: 'Object' },
      nullElements: { type: 'Array' },
      nullEntries: { type: 'Map' },
      nestedObject: {
        type: 'Object',
        fields: {
          child: { type: 'Object' },
          arrayChild: {
            type: 'Array',
            elements: [
              { type: 'Object' },
            ],
          },
        },
      },
      elements: { type: 'Array' },
      entries: { type: 'Map' },
      fields: { type: 'Object' },
      propertyCollision: {
        type: 'Object',
        fields: {
          elements: { type: 'Array' },
          entries: { type: 'Map' },
          fields: { type: 'Object' },
        },
      },
      nonEmptyObject: {
        type: 'Object',
        fields: {
          value: { type: 'number', value: '1' },
          emptyNested: { type: 'Object' },
        },
      },
      nonEmptyArray: {
        type: 'Array',
        elements: [
          { type: 'number', value: '1' },
          { type: 'Object' },
        ],
      },
      nonEmptyMap: {
        type: 'Map',
        entries: [
          [
            { type: 'string', value: 'key' },
            { type: 'Object' },
          ],
        ],
      },
      metadata: {
        type: 'Object',
        notCapturedReason: 'fieldCount',
        size: 100,
      },
    })
  })

  it('waits for in-flight breakpoint hits', (done) => {
    childProcess = fork(path.join(__dirname, 'target-app', 'test-visibility-dynamic-instrumentation-script.js'))

    const messages = []
    childProcess.on('message', (message) => {
      messages.push(message)

      if (!message.drained) return

      assert.ok(messages[0].snapshot)
      assert.ok(messages.some(({ drained }) => drained))
      done()
    })
  })

  it('keeps setting probes after setting one failed', async () => {
    childProcess = fork(path.join(__dirname, 'target-app', 'failed-probe-script.js'))

    const [message] = await once(childProcess, 'message')

    assert.strictEqual(message.exitCode, undefined)
    assert.strictEqual(message.snapshot.captures.lines[10].locals.localVar.value, '1')
  })

  it('does not acknowledge drains before queued breakpoint hits', async () => {
    const breakpointSetChannel = new EventEmitter()
    const breakpointHitChannel = new EventEmitter()
    const breakpointRemoveChannel = new EventEmitter()
    const postedBreakpointHits = []
    let resolveStack
    const session = new EventEmitter()
    session.post = sinon.stub()
    session.post.withArgs('Debugger.enable').resolves()
    session.post.withArgs('Debugger.setBreakpoint').resolves({ breakpointId: 'breakpoint-id' })
    session.post.withArgs('Debugger.resume').resolves()
    breakpointSetChannel.postMessage = sinon.stub()
    breakpointHitChannel.postMessage = (message) => {
      postedBreakpointHits.push(message)
    }
    breakpointRemoveChannel.postMessage = sinon.stub()

    proxyquire('../../../src/ci-visibility/dynamic-instrumentation/worker', {
      worker_threads: {
        workerData: {
          config: {},
          breakpointSetChannel,
          breakpointHitChannel,
          breakpointRemoveChannel,
        },
      },
      crypto: {
        randomUUID: () => 'snapshot-id',
      },
      '../../../debugger/devtools_client/session': session,
      '../../../debugger/devtools_client/source-maps': {
        getGeneratedPosition: sinon.stub(),
      },
      '../../../debugger/devtools_client/snapshot': {
        getLocalStateForCallFrame: () => ({
          processLocalState: () => ({ localVariable: { type: 'number', value: '1' } }),
        }),
      },
      '../../../debugger/devtools_client/snapshot/constants': {
        DEFAULT_MAX_REFERENCE_DEPTH: 1,
        DEFAULT_MAX_COLLECTION_SIZE: 1,
        DEFAULT_MAX_FIELD_COUNT: 1,
        DEFAULT_MAX_LENGTH: 1,
      },
      '../../../debugger/devtools_client/state': {
        findScriptFromPartialPath: () => ({ url: 'file.js', scriptId: 'script-id' }),
        getStackFromCallFrames: () => new Promise(resolve => {
          resolveStack = resolve
        }),
      },
      '../../../log': {
        error: () => {},
        warn: () => {},
      },
    })

    breakpointSetChannel.emit('message', { id: 'probe-id', file: 'file.js', line: 10 })
    await setImmediatePromise()

    breakpointHitChannel.emit('message', { drainRequestId: 'drain-id' })
    session.emit('Debugger.paused', {
      params: {
        hitBreakpoints: ['breakpoint-id'],
        callFrames: [{ callFrameId: 'call-frame-id' }],
      },
    })

    await setImmediatePromise()
    assert.deepStrictEqual(postedBreakpointHits, [])

    resolveStack([{ fileName: 'file.js' }])
    await setImmediatePromise()
    await setImmediatePromise()

    assert.deepStrictEqual(postedBreakpointHits, [
      {
        snapshot: {
          id: 'snapshot-id',
          timestamp: postedBreakpointHits[0].snapshot.timestamp,
          probe: {
            id: 'probe-id',
            version: 0,
            location: {
              file: 'file.js',
              lines: ['10'],
            },
          },
          captures: {
            lines: {
              10: {
                locals: {
                  localVariable: {
                    type: 'number',
                    value: '1',
                  },
                },
              },
            },
          },
          stack: [{ fileName: 'file.js' }],
          language: 'javascript',
        },
      },
      {
        drainRequestId: 'drain-id',
      },
    ])
  })

  it('adds process tags to snapshots when process tag propagation is enabled', async () => {
    const breakpointSetChannel = new EventEmitter()
    const breakpointHitChannel = new EventEmitter()
    const breakpointRemoveChannel = new EventEmitter()
    const postedBreakpointHits = []
    const session = new EventEmitter()
    const processTags = {
      initialize: sinon.stub(),
      DYNAMIC_INSTRUMENTATION_FIELD_NAME: 'process_tags',
      tagsObject: {
        'entrypoint.type': 'script',
        'package.json.name': 'dd-trace',
      },
    }
    session.post = sinon.stub()
    session.post.withArgs('Debugger.enable').resolves()
    session.post.withArgs('Debugger.setBreakpoint').resolves({ breakpointId: 'breakpoint-id' })
    session.post.withArgs('Debugger.resume').resolves()
    breakpointSetChannel.postMessage = sinon.stub()
    breakpointHitChannel.postMessage = (message) => {
      postedBreakpointHits.push(message)
    }
    breakpointRemoveChannel.postMessage = sinon.stub()

    proxyquire('../../../src/ci-visibility/dynamic-instrumentation/worker', {
      worker_threads: {
        workerData: {
          config: {
            propagateProcessTags: {
              enabled: true,
            },
          },
          breakpointSetChannel,
          breakpointHitChannel,
          breakpointRemoveChannel,
        },
      },
      crypto: {
        randomUUID: () => 'snapshot-id',
      },
      '../../../debugger/devtools_client/session': session,
      '../../../debugger/devtools_client/source-maps': {
        getGeneratedPosition: sinon.stub(),
      },
      '../../../debugger/devtools_client/snapshot': {
        getLocalStateForCallFrame: () => ({
          processLocalState: () => ({ localVariable: { type: 'number', value: '1' } }),
        }),
      },
      '../../../debugger/devtools_client/snapshot/constants': {
        DEFAULT_MAX_REFERENCE_DEPTH: 1,
        DEFAULT_MAX_COLLECTION_SIZE: 1,
        DEFAULT_MAX_FIELD_COUNT: 1,
        DEFAULT_MAX_LENGTH: 1,
      },
      '../../../debugger/devtools_client/state': {
        findScriptFromPartialPath: () => ({ url: 'file.js', scriptId: 'script-id' }),
        getStackFromCallFrames: () => [{ fileName: 'file.js' }],
      },
      '../../../log': {
        error: () => {},
        warn: () => {},
      },
      '../../../process-tags': processTags,
    })

    breakpointSetChannel.emit('message', { id: 'probe-id', file: 'file.js', line: 10 })
    await setImmediatePromise()

    session.emit('Debugger.paused', {
      params: {
        hitBreakpoints: ['breakpoint-id'],
        callFrames: [{ callFrameId: 'call-frame-id' }],
      },
    })
    await setImmediatePromise()

    assert.strictEqual(processTags.initialize.callCount, 1)
    assert.strictEqual('processTags' in postedBreakpointHits[0], false)
    assert.deepStrictEqual(postedBreakpointHits[0].snapshot.process_tags, {
      'entrypoint.type': 'script',
      'package.json.name': 'dd-trace',
    })
  })

  it('retries enabling the debugger for the next probe after enabling it failed', async () => {
    const breakpointSetChannel = new EventEmitter()
    const breakpointHitChannel = new EventEmitter()
    const breakpointRemoveChannel = new EventEmitter()
    const session = new EventEmitter()
    const enableError = new Error('Inspector method "Debugger.enable" requires an active inspector')
    session.post = sinon.stub()
    session.post.withArgs('Debugger.enable').rejects(enableError)
    breakpointSetChannel.postMessage = (message) => breakpointSetChannel.emit('acknowledged', message)
    breakpointHitChannel.postMessage = sinon.stub()
    breakpointRemoveChannel.postMessage = sinon.stub()

    proxyquire('../../../src/ci-visibility/dynamic-instrumentation/worker', {
      worker_threads: {
        workerData: {
          config: {},
          breakpointSetChannel,
          breakpointHitChannel,
          breakpointRemoveChannel,
        },
      },
      '../../../debugger/devtools_client/session': session,
      '../../../debugger/devtools_client/source-maps': {
        getGeneratedPosition: sinon.stub(),
      },
      '../../../debugger/devtools_client/snapshot': {
        getLocalStateForCallFrame: sinon.stub(),
      },
      '../../../debugger/devtools_client/state': {
        // No script is loaded until the debugger has been enabled
        findScriptFromPartialPath: () => undefined,
        getStackFromCallFrames: sinon.stub(),
      },
      '../../../log': {
        error: () => {},
        warn: () => {},
      },
    })
    const acknowledgements = []
    for (const id of ['probe-1', 'probe-2']) {
      const acknowledged = once(breakpointSetChannel, 'acknowledged')
      breakpointSetChannel.emit('message', { id, file: 'file.js', line: 10 })
      const [acknowledgement] = await acknowledged
      acknowledgements.push(acknowledgement)
    }

    sinon.assert.calledTwice(session.post.withArgs('Debugger.enable'))
    assert.deepStrictEqual(acknowledgements, [
      { probeId: 'probe-1', error: enableError },
      { probeId: 'probe-2', error: enableError },
    ])
  })

  it('acknowledges failed probe operations with their errors and keeps handling probes', async () => {
    const breakpointSetChannel = new EventEmitter()
    const breakpointHitChannel = new EventEmitter()
    const breakpointRemoveChannel = new EventEmitter()
    const session = new EventEmitter()
    const setBreakpointError = new Error('Could not resolve breakpoint')
    session.post = sinon.stub()
    session.post.withArgs('Debugger.enable').resolves()
    session.post.withArgs('Debugger.setBreakpoint')
      .onFirstCall().rejects(setBreakpointError)
      .onSecondCall().resolves({ breakpointId: 'breakpoint-id' })
    session.post.withArgs('Debugger.removeBreakpoint').resolves()
    breakpointSetChannel.postMessage = (message) => breakpointSetChannel.emit('acknowledged', message)
    breakpointHitChannel.postMessage = sinon.stub()
    breakpointRemoveChannel.postMessage = (message) => breakpointRemoveChannel.emit('acknowledged', message)

    proxyquire('../../../src/ci-visibility/dynamic-instrumentation/worker', {
      worker_threads: {
        workerData: {
          config: {},
          breakpointSetChannel,
          breakpointHitChannel,
          breakpointRemoveChannel,
        },
      },
      '../../../debugger/devtools_client/session': session,
      '../../../debugger/devtools_client/source-maps': {
        getGeneratedPosition: sinon.stub(),
      },
      '../../../debugger/devtools_client/snapshot': {
        getLocalStateForCallFrame: sinon.stub(),
      },
      '../../../debugger/devtools_client/state': {
        findScriptFromPartialPath: (file) => file === 'file.js' ? { url: 'file.js', scriptId: 'script-id' } : undefined,
        getStackFromCallFrames: sinon.stub(),
      },
      '../../../log': {
        error: () => {},
        warn: () => {},
      },
    })

    /**
     * @param {EventEmitter} channel
     * @param {object|string} message
     */
    const request = async (channel, message) => {
      const acknowledged = once(channel, 'acknowledged')
      channel.emit('message', message)
      const [acknowledgement] = await acknowledged
      return acknowledgement
    }

    assert.deepStrictEqual(await request(breakpointRemoveChannel, 'probe-1'), {
      probeId: 'probe-1',
      error: new Error('Cannot remove probe probe-1: Debugger not started'),
    })
    assert.deepStrictEqual(await request(breakpointSetChannel, { id: 'probe-1', file: 'missing.js', line: 10 }), {
      probeId: 'probe-1',
      error: new Error('No loaded script found for missing.js'),
    })
    assert.deepStrictEqual(await request(breakpointRemoveChannel, 'probe-1'), {
      probeId: 'probe-1',
      error: new Error('Unknown probe id: probe-1'),
    })
    assert.deepStrictEqual(await request(breakpointSetChannel, { id: 'probe-2', file: 'file.js', line: 10 }), {
      probeId: 'probe-2',
      error: setBreakpointError,
    })
    assert.deepStrictEqual(await request(breakpointSetChannel, { id: 'probe-3', file: 'file.js', line: 10 }), {
      probeId: 'probe-3',
      error: undefined,
    })
    assert.deepStrictEqual(await request(breakpointRemoveChannel, 'probe-3'), {
      probeId: 'probe-3',
      error: undefined,
    })
    sinon.assert.calledOnceWithExactly(
      session.post.withArgs('Debugger.removeBreakpoint'),
      'Debugger.removeBreakpoint',
      { breakpointId: 'breakpoint-id' }
    )
  })

  it('logs the errors of failed probe operations and still settles them', async () => {
    const worker = new EventEmitter()
    worker.unref = sinon.stub()
    const log = {
      debug: sinon.stub(),
      error: sinon.stub(),
      warn: sinon.stub(),
    }
    const createDynamicInstrumentation = proxyquire('../../../src/ci-visibility/dynamic-instrumentation', {
      worker_threads: {
        Worker: sinon.stub().returns(worker),
        threadId: 0,
      },
      '../../config/helper': {
        getEnvironmentVariables: sinon.stub().returns({}),
      },
      '../../debugger/config': sinon.stub().returns({}),
      '../../log': log,
    })
    const dynamicInstrumentation = createDynamicInstrumentation({})
    const { breakpointSetChannel, breakpointHitChannel, breakpointRemoveChannel } = dynamicInstrumentation

    const [probeId, setPromise] = dynamicInstrumentation.addLineProbe({ file: 'test.js', line: 23 }, sinon.stub())
    const setError = new Error('No loaded script found for test.js')
    const removeError = new Error(`Unknown probe id: ${probeId}`)
    breakpointSetChannel.port1.postMessage({ probeId, error: setError })
    await setPromise

    const removalRequested = once(breakpointRemoveChannel.port1, 'message')
    const removePromise = dynamicInstrumentation.removeProbe(probeId)
    await removalRequested
    const drainRequested = once(breakpointHitChannel.port1, 'message')
    breakpointRemoveChannel.port1.postMessage({ probeId, error: removeError })
    const [{ drainRequestId }] = await drainRequested
    breakpointHitChannel.port1.postMessage({ drainRequestId })
    await removePromise

    // The errors arrive as structured clones, so the assertion compares their messages rather than their identities.
    assert.deepStrictEqual(log.error.args, [
      ['Test Optimization - Dynamic Instrumentation failed to set probe', setError],
      ['Test Optimization - Dynamic Instrumentation failed to remove probe', removeError],
    ])

    breakpointSetChannel.port1.close()
    breakpointSetChannel.port2.close()
    breakpointHitChannel.port1.close()
    breakpointHitChannel.port2.close()
    breakpointRemoveChannel.port1.close()
    breakpointRemoveChannel.port2.close()
  })

  it('serializes probe replacement, cancels queued setup, and releases removed state', async () => {
    const worker = new EventEmitter()
    worker.unref = sinon.stub()
    const Worker = sinon.stub().returns(worker)
    const randomUUID = sinon.stub()
    randomUUID.onFirstCall().returns('probe-1')
    randomUUID.onSecondCall().returns('probe-2')
    randomUUID.onThirdCall().returns('drain-1')
    const createDynamicInstrumentation = proxyquire('../../../src/ci-visibility/dynamic-instrumentation', {
      worker_threads: {
        Worker,
        threadId: 0,
      },
      crypto: {
        randomUUID,
      },
      '../../config/helper': {
        getEnvironmentVariables: sinon.stub().returns({}),
      },
      '../../debugger/config': sinon.stub().returns({}),
    })
    const dynamicInstrumentation = createDynamicInstrumentation({})
    const setPostMessage = sinon.spy(dynamicInstrumentation.breakpointSetChannel.port2, 'postMessage')
    const removePostMessage = sinon.spy(dynamicInstrumentation.breakpointRemoveChannel.port2, 'postMessage')
    const onHitFirstProbe = sinon.spy()

    const [firstProbeId, firstSetPromise] = dynamicInstrumentation.addLineProbe(
      { file: 'test.js', line: 23 },
      onHitFirstProbe
    )
    const firstRemovePromise = dynamicInstrumentation.removeProbe(firstProbeId)
    assert.strictEqual(dynamicInstrumentation.removeProbe(firstProbeId), firstRemovePromise)
    const [secondProbeId, secondSetPromise] = dynamicInstrumentation.addLineProbe(
      { file: 'test.js', line: 23 },
      sinon.stub()
    )
    const secondRemovePromise = dynamicInstrumentation.removeProbe(secondProbeId)

    sinon.assert.calledOnce(setPostMessage)
    sinon.assert.notCalled(removePostMessage)

    await Promise.all([
      secondSetPromise,
      secondRemovePromise,
      dynamicInstrumentation.removeProbe(secondProbeId),
      dynamicInstrumentation.removeProbe(),
    ])

    dynamicInstrumentation.breakpointSetChannel.port1.postMessage({ probeId: firstProbeId })
    await firstSetPromise
    await setImmediatePromise()

    sinon.assert.calledOnce(setPostMessage)
    sinon.assert.calledOnceWithExactly(removePostMessage, firstProbeId)

    const firstProbeSnapshot = { probe: { id: firstProbeId } }
    dynamicInstrumentation.breakpointHitChannel.port1.postMessage({ snapshot: firstProbeSnapshot })
    await setImmediatePromise()
    sinon.assert.calledOnceWithExactly(onHitFirstProbe, { snapshot: firstProbeSnapshot })

    const drainRequestPromise = once(dynamicInstrumentation.breakpointHitChannel.port1, 'message')
    dynamicInstrumentation.breakpointRemoveChannel.port1.postMessage({ probeId: firstProbeId })
    const [{ drainRequestId }] = await drainRequestPromise
    dynamicInstrumentation.breakpointHitChannel.port1.postMessage({ drainRequestId })
    await firstRemovePromise

    dynamicInstrumentation.breakpointHitChannel.port1.postMessage({ snapshot: firstProbeSnapshot })
    await setImmediatePromise()
    sinon.assert.calledOnce(onHitFirstProbe)

    dynamicInstrumentation.breakpointSetChannel.port1.close()
    dynamicInstrumentation.breakpointSetChannel.port2.close()
    dynamicInstrumentation.breakpointHitChannel.port1.close()
    dynamicInstrumentation.breakpointHitChannel.port2.close()
    dynamicInstrumentation.breakpointRemoveChannel.port1.close()
    dynamicInstrumentation.breakpointRemoveChannel.port2.close()
  })

  it('resumes the debugger when Debugger.paused fires without hitBreakpoints or on capture errors', async () => {
    const breakpointSetChannel = new EventEmitter()
    const breakpointHitChannel = new EventEmitter()
    const breakpointRemoveChannel = new EventEmitter()
    const postedBreakpointHits = []
    const session = new EventEmitter()
    const log = {
      error: sinon.stub(),
      warn: sinon.stub(),
    }
    session.post = sinon.stub()
    session.post.withArgs('Debugger.enable').resolves()
    session.post.withArgs('Debugger.setBreakpoint').resolves({ breakpointId: 'breakpoint-id' })
    session.post.withArgs('Debugger.resume').resolves()
    breakpointSetChannel.postMessage = sinon.stub()
    breakpointHitChannel.postMessage = (message) => postedBreakpointHits.push(message)
    breakpointRemoveChannel.postMessage = sinon.stub()

    const stackError = new Error('stack capture failed')
    proxyquire('../../../src/ci-visibility/dynamic-instrumentation/worker', {
      worker_threads: {
        workerData: {
          config: {},
          breakpointSetChannel,
          breakpointHitChannel,
          breakpointRemoveChannel,
        },
      },
      '../../../debugger/devtools_client/session': session,
      '../../../debugger/devtools_client/source-maps': {
        getGeneratedPosition: sinon.stub(),
      },
      '../../../debugger/devtools_client/snapshot': {
        getLocalStateForCallFrame: sinon.stub().rejects(new Error('should not be called')),
      },
      '../../../debugger/devtools_client/snapshot/constants': {
        DEFAULT_MAX_REFERENCE_DEPTH: 1,
        DEFAULT_MAX_COLLECTION_SIZE: 1,
        DEFAULT_MAX_FIELD_COUNT: 1,
        DEFAULT_MAX_LENGTH: 1,
      },
      '../../../debugger/devtools_client/state': {
        findScriptFromPartialPath: () => ({ url: 'file.js', scriptId: 'script-id' }),
        getStackFromCallFrames: sinon.stub().rejects(stackError),
      },
      '../../../log': log,
    })

    breakpointSetChannel.emit('message', { id: 'probe-id', file: 'file.js', line: 10 })
    await setImmediatePromise()

    // User `debugger;` pause with missing or empty hitBreakpoints must still resume cleanly.
    session.emit('Debugger.paused', { params: { callFrames: [] } })
    session.emit('Debugger.paused', { params: { hitBreakpoints: [], callFrames: [] } })
    await setImmediatePromise()

    // Capture failure during a matched breakpoint hit must resume in finally and still drain.
    breakpointHitChannel.emit('message', { drainRequestId: 'drain-after-error' })
    session.emit('Debugger.paused', {
      params: {
        hitBreakpoints: ['breakpoint-id'],
        callFrames: [{ callFrameId: 'call-frame-id' }],
      },
    })
    await setImmediatePromise()
    await setImmediatePromise()

    sinon.assert.callCount(session.post.withArgs('Debugger.resume'), 3)
    sinon.assert.calledWithExactly(log.error, 'Error handling breakpoint hit', stackError)
    assert.deepStrictEqual(postedBreakpointHits, [{ drainRequestId: 'drain-after-error' }])
  })

  it('handles DI worker startup failure without throwing or stalling subsequent calls', async () => {
    const startError = new Error('worker failed to start')
    const log = {
      debug: sinon.stub(),
      error: sinon.stub(),
      warn: sinon.stub(),
    }
    const Worker = sinon.stub().throws(startError)
    const createDynamicInstrumentation = proxyquire('../../../src/ci-visibility/dynamic-instrumentation', {
      worker_threads: {
        Worker,
        threadId: 0,
      },
      '../../config/helper': {
        getEnvironmentVariables: sinon.stub().returns({}),
      },
      '../../debugger/config': sinon.stub().returns({}),
      '../../log': log,
    })
    const dynamicInstrumentation = createDynamicInstrumentation({})

    const [probeId, setPromise] = dynamicInstrumentation.addLineProbe({ file: 'test.js', line: 10 }, sinon.stub())
    assert.strictEqual(probeId, undefined)
    await Promise.all([
      setPromise,
      dynamicInstrumentation.isReady(),
      dynamicInstrumentation.removeProbe(probeId),
      dynamicInstrumentation.waitForInFlightBreakpointHits(),
    ])

    // Does not repeatedly try to spawn the worker after failure.
    const [secondProbeId, secondSetPromise] = dynamicInstrumentation.addLineProbe(
      { file: 'test.js', line: 20 },
      sinon.stub()
    )
    assert.strictEqual(secondProbeId, undefined)
    await secondSetPromise
    sinon.assert.calledOnce(Worker)
    sinon.assert.calledWithExactly(
      log.error,
      'Failed to start Test Visibility - Dynamic Instrumentation worker',
      startError
    )

    dynamicInstrumentation.breakpointSetChannel.port1.close()
    dynamicInstrumentation.breakpointSetChannel.port2.close()
    dynamicInstrumentation.breakpointHitChannel.port1.close()
    dynamicInstrumentation.breakpointHitChannel.port2.close()
    dynamicInstrumentation.breakpointRemoveChannel.port1.close()
    dynamicInstrumentation.breakpointRemoveChannel.port2.close()
  })

  it('clears worker state and settles pending probe and drain promises when the DI worker exits', async () => {
    const worker = new EventEmitter()
    worker.unref = sinon.stub()
    const Worker = sinon.stub().returns(worker)
    const log = {
      debug: sinon.stub(),
      error: sinon.stub(),
      warn: sinon.stub(),
    }
    const createDynamicInstrumentation = proxyquire('../../../src/ci-visibility/dynamic-instrumentation', {
      worker_threads: {
        Worker,
        threadId: 0,
      },
      '../../config/helper': {
        getEnvironmentVariables: sinon.stub().returns({}),
      },
      '../../debugger/config': sinon.stub().returns({}),
      '../../log': log,
    })
    const dynamicInstrumentation = createDynamicInstrumentation({})

    const [probeId, setPromise] = dynamicInstrumentation.addLineProbe({ file: 'test.js', line: 10 }, sinon.stub())
    const removePromise = dynamicInstrumentation.removeProbe(probeId)
    const drainPromise = dynamicInstrumentation.waitForInFlightBreakpointHits()

    worker.emit('exit', 1)

    await Promise.all([
      setPromise,
      removePromise,
      drainPromise,
      dynamicInstrumentation.isReady(),
    ])
    assert.strictEqual(dynamicInstrumentation.worker, null)
    sinon.assert.calledWithExactly(
      log.error,
      'Test Visibility - Dynamic Instrumentation worker exited with code %s',
      1
    )

    // Subsequent calls settle immediately without attempting to reuse neutered ports.
    const [nextProbeId, nextSetPromise] = dynamicInstrumentation.addLineProbe(
      { file: 'test.js', line: 15 },
      sinon.stub()
    )
    assert.strictEqual(nextProbeId, undefined)
    await Promise.all([
      nextSetPromise,
      dynamicInstrumentation.waitForInFlightBreakpointHits(),
    ])
    sinon.assert.calledOnce(Worker)

    dynamicInstrumentation.breakpointSetChannel.port1.close()
    dynamicInstrumentation.breakpointSetChannel.port2.close()
    dynamicInstrumentation.breakpointHitChannel.port1.close()
    dynamicInstrumentation.breakpointHitChannel.port2.close()
    dynamicInstrumentation.breakpointRemoveChannel.port1.close()
    dynamicInstrumentation.breakpointRemoveChannel.port2.close()
  })
})
