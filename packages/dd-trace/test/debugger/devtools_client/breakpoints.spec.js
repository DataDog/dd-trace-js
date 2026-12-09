'use strict'

const assert = require('node:assert/strict')
const { setImmediate: setImmediatePromise } = require('node:timers/promises')
const { inspect } = require('node:util')

const { beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

const { assertObjectContains } = require('../../../../../integration-tests/helpers')
require('../../setup/mocha')

const { compileBreakpointCondition } = require('../../../src/debugger/devtools_client/probe_sampler')
const SafeError = require('../../../src/log/safe-error')

// The default budget: 10,000 events per hour
const DEFAULT_BUDGET = { limit: 10_000, unit: 'HOUR', windowNs: 3_600_000_000_000 }

describe('breakpoints', function () {
  /** @type {typeof import('../../../src/debugger/devtools_client/breakpoints')} */
  let breakpoints
  /**
   * @type {{
   *   post: sinon.SinonStub;
   *   on: Function;
   *   '@noCallThru': boolean;
   * }}
   */
  let sessionMock
  /**
   * @type {{
   *   getGeneratedPosition: sinon.SinonStub;
   *   '@noCallThru': boolean;
   * }}
   */
  let sourceMapsMock
  /**
   * @type {{
   *   debug: sinon.SinonStub;
   *   error: sinon.SinonStub;
   *   '@noCallThru': boolean;
   * }}
   */
  let logMock
  /** @type {() => void} */
  let scriptLoadingStabilizedCallback
  /**
   * @type {{
   *   findScriptFromPartialPath: sinon.SinonStub;
   *   clearState: sinon.SinonStub;
   *   locationToBreakpoint: Map<string, {
   *     id: string;
   *     location: { scriptId: string; lineNumber: number; columnNumber: number };
   *     locationKey: string;
   *   }>;
   *   breakpointToProbes: Map<string, Map<string, {
   *     id: string;
   *     version: number;
   *     samplingIndex: number;
   *     where: { sourceFile: string; lines: string[] };
   *     when: { json: { eq: [{ ref: string; value: unknown }]; dsl: string }; dsl: string };
   *     sampling?: { snapshotsPerSecond: number };
   *     captureSnapshot: boolean;
   *     capture?: import('../../../src/debugger/devtools_client/snapshot').CaptureLimits;
   *     location: { file: string; lines: string[] };
   *     templateRequiresEvaluation: boolean;
   *     template: string;
   *     templateRedactionErrors?: { expr: string; message: string }[];
   *     nsBetweenSampling: bigint;
   *     budget?: { limit: number; unit: string; windowNs: number };
   *     compiledCaptureExpressions?:
   *       import('../../../src/debugger/devtools_client/snapshot').CompiledCaptureExpression[];
   *   }>>;
   *   probeToLocation: Map<string, string>;
   *   samplingIndexToProbe: Map<number, object>;
   *   '@noCallThru': boolean;
   * }}
   */
  let stateMock

  const breakpointId = 'bp-script-1:9:0'
  const budget = DEFAULT_BUDGET

  beforeEach(function () {
    sessionMock = {
      post: sinon.stub().callsFake((method, { location } = {}) => {
        if (method === 'Debugger.setBreakpoint') {
          return Promise.resolve({
            breakpointId: `bp-${location.scriptId}:${location.lineNumber}:${location.columnNumber}`,
          })
        }
        return Promise.resolve({})
      }),
      /**
       * @param {string} event
       * @param {() => void} callback
       */
      on (event, callback) {
        if (event === 'scriptLoadingStabilized') {
          scriptLoadingStabilizedCallback = callback
          callback()
        }
      },
      '@noCallThru': true,
    }

    sourceMapsMock = {
      getGeneratedPosition: sinon.stub(),
      '@noCallThru': true,
    }

    logMock = {
      debug: sinon.stub(),
      error: sinon.stub(),
      '@noCallThru': true,
    }

    stateMock = {
      findScriptFromPartialPath: sinon.stub().returns({
        url: 'file:///path/to/test.js',
        scriptId: 'script-1',
        sourceMapURL: null,
        source: null,
      }),
      clearState: sinon.stub(),
      locationToBreakpoint: new Map(),
      breakpointToProbes: new Map(),
      probeToLocation: new Map(),
      samplingIndexToProbe: new Map(),
      '@noCallThru': true,
    }

    const load = proxyquire.noCallThru()
    const redaction = load('../../../src/debugger/devtools_client/snapshot/redaction', {
      '../config': {
        dynamicInstrumentation: {
          DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS: [],
          DD_DYNAMIC_INSTRUMENTATION_REDACTION_EXCLUDED_IDENTIFIERS: [],
        },
      },
    })
    const condition = load('../../../src/debugger/devtools_client/condition', { './snapshot/redaction': redaction })

    breakpoints = proxyquire('../../../src/debugger/devtools_client/breakpoints', {
      './condition': condition,
      './session': sessionMock,
      './source-maps': sourceMapsMock,
      './state': stateMock,
      './log': logMock,
    })
  })

  describe('addBreakpoint', function () {
    it('should enable debugger for the first breakpoint', async function () {
      await addProbe()

      sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.enable')
      sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.setBreakpoint', {
        location: {
          scriptId: 'script-1',
          lineNumber: 9,
          columnNumber: 0,
        },
        condition: compileBreakpointCondition([
          { id: 'probe-1', samplingIndex: 0, nsBetweenSampling: 200000n, budget },
        ]),
      })
      sinon.assert.calledTwice(sessionMock.post)
    })

    it('should not enable debugger for subsequent breakpoints', async function () {
      await addProbe()
      sessionMock.post.resetHistory()

      await addProbe({ id: 'probe-2', where: { sourceFile: 'test2.js', lines: ['20'] } })

      sinon.assert.calledOnceWithMatch(sessionMock.post, 'Debugger.setBreakpoint')
    })

    it('2nd probe should wait until the debugger has finished enabling before being applied', async function () {
      // Not enabling the debugger more than once is easy to test, but testing that the 2nd probe waits for the
      // debugger to be completely enabled before being applied is a lot harder to test. Here we rely on the order of
      // the calls to `stateMock.findScriptFromPartialPath` to be in the same order as the probes are added.

      await Promise.all([
        addProbe(),
        addProbe({ id: 'probe-2', where: { sourceFile: 'test2.js', lines: ['20'] } }),
      ])

      sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.enable')
      sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.setBreakpoint')
      sinon.assert.calledWith(sessionMock.post.thirdCall, 'Debugger.setBreakpoint')
      sinon.assert.calledThrice(sessionMock.post)

      sinon.assert.calledWith(stateMock.findScriptFromPartialPath.firstCall, 'test.js')
      sinon.assert.calledWith(stateMock.findScriptFromPartialPath.secondCall, 'test2.js')
      sinon.assert.calledTwice(stateMock.findScriptFromPartialPath)
    })

    it('should set the probe sampling interval', async function () {
      await addProbe({ sampling: { snapshotsPerSecond: 0.5 } })

      const probe = getInstalledProbe()

      // Verify nsBetweenSampling is calculated correctly
      assert.strictEqual(
        probe.nsBetweenSampling,
        2000000000n,
        'nsBetweenSampling should be 2 seconds for 0.5 samples/second'
      )
    })

    it('should default to the non-snapshot sampling rate for probes that produce no snapshot', async function () {
      await addProbe()

      // 5000 snapshots/second is the non-snapshot default
      assert.strictEqual(getInstalledProbe().nsBetweenSampling, 200_000n)
    })

    it('should default to the snapshot sampling rate for snapshot probes', async function () {
      await addProbe({ captureSnapshot: true })

      // 1 snapshot/second is the snapshot default
      assert.strictEqual(getInstalledProbe().nsBetweenSampling, 1_000_000_000n)
    })

    it('should translate source-mapped locations before setting the breakpoint', async function () {
      stateMock.findScriptFromPartialPath.returns({
        url: 'file:///path/to/test.js',
        scriptId: 'script-1',
        sourceMapURL: 'test.js.map',
        source: 'source',
      })
      sourceMapsMock.getGeneratedPosition.resolves({ line: 12, column: 4 })

      await addProbe()

      sinon.assert.calledOnceWithExactly(
        sourceMapsMock.getGeneratedPosition,
        'file:///path/to/test.js',
        'source',
        10,
        'test.js.map'
      )
      sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.setBreakpoint', {
        location: {
          scriptId: 'script-1',
          lineNumber: 11,
          columnNumber: 4,
        },
        condition: compileBreakpointCondition([
          { id: 'probe-1', samplingIndex: 0, nsBetweenSampling: 200000n, budget },
        ]),
      })
    })

    it('should throw if a source map cannot resolve the generated location', async function () {
      stateMock.findScriptFromPartialPath.returns({
        url: 'file:///path/to/test.js',
        scriptId: 'script-1',
        sourceMapURL: 'test.js.map',
        source: 'source',
      })
      sourceMapsMock.getGeneratedPosition.resolves({ line: null, column: null })

      await assert.rejects(
        addProbe(),
        {
          message: 'Could not find generated position for file:///path/to/test.js:10:0 (probe: probe-1, version: 1)',
        }
      )
    })

    describe('budget', function () {
      it('should pass the budget of the probe to the breakpoint condition', async function () {
        await addProbe({ budget: { limit: 5, unit: 'DAY', windowNs: 86_400_000_000_000 } })

        sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.setBreakpoint', {
          location: { scriptId: 'script-1', lineNumber: 9, columnNumber: 0 },
          condition: compileBreakpointCondition([{
            id: 'probe-1',
            samplingIndex: 0,
            nsBetweenSampling: 200000n,
            budget: { limit: 5, windowNs: 86_400_000_000_000 },
          }]),
        })
      })

      it('should keep the sampler state of a probe re-added for a better matching script', async function () {
        await addProbe()
        await addProbe({ id: 'probe-2' })
        sessionMock.post.resetHistory()
        stateMock.findScriptFromPartialPath.returns({
          url: 'file:///path/to/better/test.js',
          scriptId: 'script-2',
          sourceMapURL: null,
          source: null,
        })

        scriptLoadingStabilizedCallback()
        await setImmediatePromise()

        // Both probes are re-added with the sampling index they had, so the sampler keeps what they used of their
        // budgets, and the sampler state isn't removed
        sinon.assert.neverCalledWith(sessionMock.post, 'Runtime.evaluate')
        sinon.assert.calledWith(sessionMock.post, 'Debugger.setBreakpoint', {
          location: { scriptId: 'script-2', lineNumber: 9, columnNumber: 0 },
          condition: compileBreakpointCondition([
            { id: 'probe-1', samplingIndex: 0, nsBetweenSampling: 200000n, budget },
            { id: 'probe-2', samplingIndex: 1, nsBetweenSampling: 200000n, budget },
          ]),
        })
        assert.strictEqual(stateMock.samplingIndexToProbe.get(0)?.id, 'probe-1')
        assert.strictEqual(stateMock.samplingIndexToProbe.get(1)?.id, 'probe-2')
      })

      it('should remove the sampler state of a probe that fails to be re-added for a better script', async function () {
        await addProbe()
        await addProbe({ id: 'probe-2', where: { sourceFile: 'test2.js', lines: ['20'] } })
        sessionMock.post.resetHistory()
        const cause = new Error('inspector failure')
        stateMock.findScriptFromPartialPath.callsFake((path) => ({
          url: `file:///path/to/better/${path}`,
          scriptId: path === 'test.js' ? 'script-2' : 'script-1',
          sourceMapURL: null,
          source: null,
        }))
        sessionMock.post.callsFake((method, { location } = {}) => {
          if (method === 'Debugger.setBreakpoint') return Promise.reject(cause)
          return Promise.resolve({})
        })

        scriptLoadingStabilizedCallback()
        await setImmediatePromise()

        sinon.assert.calledWith(sessionMock.post, 'Runtime.evaluate', {
          expression: removeProbeExpression('probe-1', 0),
        })
        assert.strictEqual(stateMock.samplingIndexToProbe.has(0), false)
        assert.strictEqual(stateMock.samplingIndexToProbe.get(1)?.id, 'probe-2', 'should not affect other probes')
        sinon.assert.calledWith(logMock.error, '[debugger:devtools_client] Error re-evaluating probe %s', 'probe-1')
      })

      it('should give a probe that is added again after being removed a new sampling index', async function () {
        await addProbe()
        await breakpoints.removeBreakpoint({ id: 'probe-1' })
        await addProbe()

        assert.strictEqual(getInstalledProbe().samplingIndex, 1)
        assert.strictEqual(stateMock.samplingIndexToProbe.has(0), false)
      })
    })

    describe('capture limits', function () {
      it('should set default capture limits when captureSnapshot is true', async function () {
        await addProbe({ captureSnapshot: true })

        const probe = getInstalledProbe()

        assert.deepStrictEqual(probe.capture, {
          maxReferenceDepth: 3,
          maxCollectionSize: 100,
          maxFieldCount: 20,
          maxLength: 255,
        })
      })

      it('should preserve custom maxReferenceDepth and use defaults for others', async function () {
        await addProbe({
          captureSnapshot: true,
          capture: {
            maxReferenceDepth: 5,
          },
        })

        const probe = getInstalledProbe()

        assert.deepStrictEqual(probe.capture, {
          maxReferenceDepth: 5,
          maxCollectionSize: 100,
          maxFieldCount: 20,
          maxLength: 255,
        })
      })

      it('should preserve custom maxCollectionSize and use defaults for others', async function () {
        await addProbe({
          captureSnapshot: true,
          capture: {
            maxCollectionSize: 50,
          },
        })

        const probe = getInstalledProbe()

        assert.deepStrictEqual(probe.capture, {
          maxReferenceDepth: 3,
          maxCollectionSize: 50,
          maxFieldCount: 20,
          maxLength: 255,
        })
      })

      it('should preserve custom maxFieldCount and use defaults for others', async function () {
        await addProbe({
          captureSnapshot: true,
          capture: {
            maxFieldCount: 10,
          },
        })

        const probe = getInstalledProbe()

        assert.deepStrictEqual(probe.capture, {
          maxReferenceDepth: 3,
          maxCollectionSize: 100,
          maxFieldCount: 10,
          maxLength: 255,
        })
      })

      it('should preserve custom maxLength and use defaults for others', async function () {
        await addProbe({
          captureSnapshot: true,
          capture: {
            maxLength: 128,
          },
        })

        const probe = getInstalledProbe()

        assert.deepStrictEqual(probe.capture, {
          maxReferenceDepth: 3,
          maxCollectionSize: 100,
          maxFieldCount: 20,
          maxLength: 128,
        })
      })

      it('should not set capture limits when captureSnapshot is false', async function () {
        await addProbe({ captureSnapshot: false })

        const probe = getInstalledProbe()

        assert.strictEqual(probe.capture, undefined)
      })

      it('should not set capture limits when captureSnapshot is undefined', async function () {
        await addProbe()

        const probe = getInstalledProbe()

        assert.strictEqual(probe.capture, undefined)
      })
    })

    describe('add multiple probes to the same location', function () {
      it('no conditions', async function () {
        await addProbe()

        sessionMock.post.resetHistory()

        // Add second probe to same location
        await addProbe({ id: 'probe-2' })

        sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.removeBreakpoint', { breakpointId })
        sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.setBreakpoint', {
          location: {
            scriptId: 'script-1',
            lineNumber: 9,
            columnNumber: 0,
          },
          condition: compileBreakpointCondition([
            { id: 'probe-1', samplingIndex: 0, nsBetweenSampling: 200000n, budget },
            { id: 'probe-2', samplingIndex: 1, nsBetweenSampling: 200000n, budget },
          ]),
        })
        sinon.assert.calledTwice(sessionMock.post)
      })

      it('mixed: 2nd probe no condition', async function () {
        await addProbe({
          when: {
            json: { eq: [{ ref: 'foo' }, 42] },
            dsl: 'foo = 42',
          },
        })
        sessionMock.post.resetHistory()

        // Add second probe to same location
        await addProbe({ id: 'probe-2' })

        // Should remove previous breakpoint and create a new one with both probes in the sampler condition
        sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.removeBreakpoint', { breakpointId })
        sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.setBreakpoint', {
          location: {
            scriptId: 'script-1',
            lineNumber: 9,
            columnNumber: 0,
          },
          condition: compileBreakpointCondition([
            { id: 'probe-1', samplingIndex: 0, nsBetweenSampling: 200000n, condition: '(foo) === (42)', budget },
            { id: 'probe-2', samplingIndex: 1, nsBetweenSampling: 200000n, budget },
          ]),
        })
        sinon.assert.calledTwice(sessionMock.post)
      })

      it('mixed: 1st probe no condition', async function () {
        await addProbe()
        sessionMock.post.resetHistory()

        // Add second probe to same location
        await addProbe({
          id: 'probe-2',
          when: {
            json: { eq: [{ ref: 'foo' }, 42] },
            dsl: 'foo = 42',
          },
        })

        sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.removeBreakpoint', { breakpointId })
        sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.setBreakpoint', {
          location: {
            scriptId: 'script-1',
            lineNumber: 9,
            columnNumber: 0,
          },
          condition: compileBreakpointCondition([
            { id: 'probe-1', samplingIndex: 0, nsBetweenSampling: 200000n, budget },
            { id: 'probe-2', samplingIndex: 1, nsBetweenSampling: 200000n, condition: '(foo) === (42)', budget },
          ]),
        })
        sinon.assert.calledTwice(sessionMock.post)
      })

      it('all conditions', async function () {
        await addProbe({
          when: {
            json: { eq: [{ ref: 'foo' }, 42] },
            dsl: 'foo == 42',
          },
        })
        sessionMock.post.resetHistory()

        // Add second probe to same location
        await addProbe({
          id: 'probe-2',
          when: {
            json: { eq: [{ ref: 'foo' }, 43] },
            dsl: 'foo == 43',
          },
        })

        // Should remove previous breakpoint and create a new one with both probes in the sampler condition
        sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.removeBreakpoint', { breakpointId })
        sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.setBreakpoint', {
          location: {
            scriptId: 'script-1',
            lineNumber: 9,
            columnNumber: 0,
          },
          condition: compileBreakpointCondition([
            { id: 'probe-1', samplingIndex: 0, nsBetweenSampling: 200000n, condition: '(foo) === (42)', budget },
            { id: 'probe-2', samplingIndex: 1, nsBetweenSampling: 200000n, condition: '(foo) === (43)', budget },
          ]),
        })
        sinon.assert.calledTwice(sessionMock.post)
      })

      it('should allow adding multiple probes at the same location synchronously', async function () {
        // Test we don't hit a race condition where the internal state isn't updated before we try to add a new probe
        await Promise.all([
          addProbe(),
          addProbe({ id: 'probe-2' }),
        ])
        sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.enable')
        sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.setBreakpoint')
        sinon.assert.calledWith(sessionMock.post.thirdCall, 'Debugger.removeBreakpoint')
        sinon.assert.calledWith(sessionMock.post.getCall(3), 'Debugger.setBreakpoint')
        sinon.assert.callCount(sessionMock.post, 4)
      })
    })

    it('should throw error if script not found', async function () {
      stateMock.findScriptFromPartialPath.returns(null)

      await addProbe()
        .then(() => {
          throw new Error('Should not resolve')
        })
        .catch((err) => {
          assert.ok(err instanceof Error)
          assert.strictEqual(err.message, 'No loaded script found for test.js (probe: probe-1, version: 1)')
        })
    })

    it('should report why enabling the debugger failed for every probe', async function () {
      const enableError = new Error('Inspector method "Debugger.enable" requires an active inspector')
      sessionMock.post.withArgs('Debugger.enable').rejects(enableError)
      // No script is loaded until the debugger has been enabled
      stateMock.findScriptFromPartialPath.returns(undefined)

      await assert.rejects(addProbe(), enableError)
      await assert.rejects(addProbe({ id: 'probe-2' }), enableError)

      sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.enable')
      sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.enable')
      sinon.assert.calledTwice(sessionMock.post)
      sinon.assert.notCalled(stateMock.findScriptFromPartialPath)
    })

    it('should add the next probe once enabling the debugger succeeds', async function () {
      const enableError = new Error('Inspector method "Debugger.enable" requires an active inspector')
      sessionMock.post.withArgs('Debugger.enable')
        .onFirstCall().rejects(enableError)
        .onSecondCall().resolves({})

      await assert.rejects(addProbe(), enableError)
      await addProbe({ id: 'probe-2' })

      sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.enable')
      sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.enable')
      sinon.assert.calledWith(sessionMock.post.thirdCall, 'Debugger.setBreakpoint')
      sinon.assert.calledThrice(sessionMock.post)
      assert.ok(stateMock.breakpointToProbes.get(breakpointId)?.has('probe-2'))
    })

    it('should handle condition compilation errors', async function () {
      const config = {
        when: {
          json: { invalid: 'condition' },
          dsl: 'this is an invalid condition',
        },
      }

      await addProbe(config)
        .then(() => {
          throw new Error('Should not resolve')
        })
        .catch((err) => {
          assert.ok(err instanceof Error)
          assert.strictEqual(err.message,
            'Cannot compile expression: this is an invalid condition (probe: probe-1, version: 1)'
          )
        })
    })

    it('should wrap errors when setting a new breakpoint fails', async function () {
      const cause = new Error('inspector failure')
      sessionMock.post.callsFake((method, { location } = {}) => {
        if (method === 'Debugger.setBreakpoint') {
          return Promise.reject(cause)
        }
        return Promise.resolve({})
      })

      await assert.rejects(
        addProbe(),
        (err) => {
          assert(err instanceof Error)
          assert.strictEqual(err.message, 'Error setting breakpoint for probe probe-1 (version: 1)')
          assert.strictEqual(err.cause, cause)
          return true
        }
      )
    })

    it('should wrap errors when replacing a breakpoint while adding a probe fails', async function () {
      await addProbe()
      sessionMock.post.resetHistory()

      const cause = new Error('inspector failure')
      sessionMock.post.callsFake((method, { location } = {}) => {
        if (method === 'Debugger.removeBreakpoint') {
          return Promise.reject(cause)
        }
        if (method === 'Debugger.setBreakpoint') {
          return Promise.resolve({
            breakpointId: `bp-${location.scriptId}:${location.lineNumber}:${location.columnNumber}`,
          })
        }
        return Promise.resolve({})
      })

      await assert.rejects(
        addProbe({ id: 'probe-2' }),
        (err) => {
          assert(err instanceof Error)
          assert.strictEqual(err.message, 'Error replacing breakpoint while adding probe probe-2 (version: 1)')
          assert.strictEqual(err.cause, cause)
          return true
        }
      )
    })

    it('should wrap errors when setting a replacement breakpoint while adding a probe fails', async function () {
      await addProbe()
      sessionMock.post.resetHistory()

      const cause = new Error('inspector failure')
      sessionMock.post.callsFake((method, { location } = {}) => {
        if (method === 'Debugger.setBreakpoint') {
          return Promise.reject(cause)
        }
        return Promise.resolve({})
      })

      await assert.rejects(
        addProbe({ id: 'probe-2' }),
        (err) => {
          assert(err instanceof Error)
          assert.strictEqual(err.message, 'Error setting breakpoint while adding probe probe-2 (version: 1)')
          assert.strictEqual(err.cause, cause)
          return true
        }
      )
    })

    describe('captureExpressions', function () {
      it('should compile capture expressions', async function () {
        await addProbe({
          captureExpressions: [
            { name: 'myVar', expr: { dsl: 'myVar', json: { ref: 'myVar' } } },
            { name: 'obj.foo', expr: { dsl: 'myObj.myProp', json: { getmember: [{ ref: 'myObj' }, 'myProp'] } } },
          ],
        })

        const probe = getInstalledProbe()

        assert.ok(probe.compiledCaptureExpressions, 'compiledCaptureExpressions should be present')

        assert.strictEqual(probe.compiledCaptureExpressions.length, 2)
        assertObjectContains(probe.compiledCaptureExpressions, [
          { name: 'myVar', expression: 'myVar' },
          { name: 'obj.foo' },
        ])
        assert.ok(
          probe.compiledCaptureExpressions[1].expression.includes('myObj'),
          `Got: ${inspect(probe.compiledCaptureExpressions[1].expression)}`
        )
        assert.ok(
          probe.compiledCaptureExpressions[1].expression.includes('myProp'),
          `Got: ${inspect(probe.compiledCaptureExpressions[1].expression)}`
        )
      })

      it('should store per-expression capture limits', async function () {
        await addProbe({
          captureExpressions: [
            { name: 'a', expr: { dsl: 'a', json: { ref: 'a' } } },
            { name: 'b', expr: { dsl: 'b', json: { ref: 'b' } }, capture: {} },
            { name: 'c', expr: { dsl: 'c', json: { ref: 'c' } }, capture: { maxReferenceDepth: 1 } },
            {
              name: 'd',
              expr: { dsl: 'd', json: { ref: 'd' } },
              capture: { maxReferenceDepth: 1, maxCollectionSize: 2, maxFieldCount: 3, maxLength: 4 },
            },
          ],
        })

        const probe = getInstalledProbe()

        assert.deepStrictEqual(probe.compiledCaptureExpressions, [
          {
            name: 'a',
            expression: 'a',
            limits: { maxReferenceDepth: 3, maxCollectionSize: 100, maxFieldCount: 20, maxLength: 255 },
          },
          {
            name: 'b',
            expression: 'b',
            limits: { maxReferenceDepth: 3, maxCollectionSize: 100, maxFieldCount: 20, maxLength: 255 },
          },
          {
            name: 'c',
            expression: 'c',
            limits: { maxReferenceDepth: 1, maxCollectionSize: 100, maxFieldCount: 20, maxLength: 255 },
          },
          {
            name: 'd',
            expression: 'd',
            limits: { maxReferenceDepth: 1, maxCollectionSize: 2, maxFieldCount: 3, maxLength: 4 },
          },
        ])
      })

      it('should not compile capture expressions reading redacted identifiers', async function () {
        await addProbe({
          captureSnapshot: false,
          captureExpressions: [
            { name: 'a', expr: { dsl: 'a', json: { ref: 'a' } } },
            { name: 'pw', expr: { dsl: 'user.password', json: { getmember: [{ ref: 'user' }, 'password'] } } },
          ],
        })

        const probe = getInstalledProbe()

        assert.deepStrictEqual(probe.compiledCaptureExpressions, [
          {
            name: 'a',
            expression: 'a',
            limits: { maxReferenceDepth: 3, maxCollectionSize: 100, maxFieldCount: 20, maxLength: 255 },
          },
          {
            name: 'pw',
            redactionError: {
              expr: 'pw',
              message: "Could not evaluate the expression because 'password' was redacted",
            },
          },
        ])
        // The probe still produces snapshots, so it keeps the snapshot sampling rate
        assert.strictEqual(probe.nsBetweenSampling, 1_000_000_000n)
      })

      it('should handle capture expression compilation errors', async function () {
        await assert.rejects(
          addProbe({
            captureExpressions: [
              {
                name: 'invalid expr',
                expr: { dsl: 'not a valid identifier!', json: { ref: 'not a valid identifier!' } },
              },
            ],
          }),
          {
            message: 'Cannot compile capture expression: invalid expr (probe: probe-1, version: 1)',
          }
        )
      })

      it('should default to the snapshot sampling rate', async function () {
        // Capture-expression probes produce snapshots, but set `captureSnapshot: false`. They must still get the
        // snapshot default rate, or they will burst up to the global snapshot limit.
        await addProbe({
          captureSnapshot: false,
          captureExpressions: [{ name: 'myVar', expr: { dsl: 'myVar', json: { ref: 'myVar' } } }],
        })

        // 1 snapshot/second is the snapshot default
        assert.strictEqual(getInstalledProbe().nsBetweenSampling, 1_000_000_000n)
        // The breakpoint condition must agree that the probe produces snapshots, so the runtime sampler also applies
        // the global snapshot limit to it.
        assert.match(
          /** @type {string} */ (sessionMock.post.secondCall.args[1].condition),
          /makeSampleDecision\(0, "probe-1", 1000000000n, true, /
        )
      })

      it('should respect an explicit sampling rate', async function () {
        await addProbe({
          captureSnapshot: false,
          sampling: { snapshotsPerSecond: 0.5 },
          captureExpressions: [{ name: 'myVar', expr: { dsl: 'myVar', json: { ref: 'myVar' } } }],
        })

        assert.strictEqual(getInstalledProbe().nsBetweenSampling, 2_000_000_000n)
      })

      it('should default to the non-snapshot sampling rate if captureExpressions is empty', async function () {
        await addProbe({ captureSnapshot: false, captureExpressions: [] })

        // 5000 snapshots/second is the non-snapshot default
        assert.strictEqual(getInstalledProbe().nsBetweenSampling, 200_000n)
      })

      it('should not set compiledCaptureExpressions if captureExpressions is empty', async function () {
        await addProbe({
          captureExpressions: [],
        })

        const probe = getInstalledProbe()

        assert.strictEqual(probe.compiledCaptureExpressions, undefined)
      })

      it('should discard a remotely supplied compiledCaptureExpressions without captureExpressions', async function () {
        await addProbe({ compiledCaptureExpressions: suppliedCompiledCaptureExpressions() })

        const probe = getInstalledProbe()

        assert.strictEqual(probe.compiledCaptureExpressions, undefined)
        assert.strictEqual(probe.nsBetweenSampling, 200_000n)
      })

      it('should discard a supplied compiledCaptureExpressions with empty captureExpressions', async function () {
        await addProbe({ captureExpressions: [], compiledCaptureExpressions: suppliedCompiledCaptureExpressions() })

        assert.strictEqual(getInstalledProbe().compiledCaptureExpressions, undefined)
      })
    })

    describe('templates', function () {
      it('should record the evaluation errors of template segments reading redacted identifiers', async function () {
        await addProbe({
          segments: [
            { str: 'user: ' },
            { dsl: 'user.name', json: { getmember: [{ ref: 'user' }, 'name'] } },
            { str: ', secret: ' },
            { dsl: 'secret', json: { ref: 'secret' } },
          ],
        })

        const probe = getInstalledProbe()

        assert.strictEqual(probe.templateRequiresEvaluation, true)
        assert.match(probe.template, /,", secret: ","\{redacted\}"\]$/)
        assert.deepStrictEqual(probe.templateRedactionErrors, [
          { expr: 'secret', message: "Could not evaluate the expression because 'secret' was redacted" },
        ])
      })

      it('should not record evaluation errors if no template segment reads a redacted identifier', async function () {
        await addProbe({
          segments: [{ str: 'user: ' }, { dsl: 'user.name', json: { getmember: [{ ref: 'user' }, 'name'] } }],
        })

        assert.strictEqual(getInstalledProbe().templateRedactionErrors, undefined)
      })
    })
  })

  describe('removeBreakpoint', function () {
    it('should disable debugger instead of removing the breakpoint if it is the last breakpoint', async function () {
      await addProbe()
      sessionMock.post.resetHistory()

      await breakpoints.removeBreakpoint({ id: 'probe-1' })

      sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.disable')
      // The sampler state is only removed once the breakpoint no longer samples the probe
      sinon.assert.calledWith(sessionMock.post.secondCall, 'Runtime.evaluate', {
        expression: removeProbeExpression('probe-1', 0),
      })
      sinon.assert.calledTwice(sessionMock.post)
      sinon.assert.calledOnce(stateMock.clearState)
    })

    it('should not disable debugger when there are other breakpoints', async function () {
      await addProbe()
      await addProbe({ id: 'probe-2', where: { sourceFile: 'test2.js', lines: ['20'] } })
      sessionMock.post.resetHistory()

      await breakpoints.removeBreakpoint({ id: 'probe-1' })

      sinon.assert.calledWith(sessionMock.post.firstCall,
        'Debugger.removeBreakpoint',
        { breakpointId }
      )
      sinon.assert.calledWith(sessionMock.post.secondCall, 'Runtime.evaluate', {
        expression: removeProbeExpression('probe-1', 0),
      })
      sinon.assert.calledTwice(sessionMock.post)
      sinon.assert.notCalled(stateMock.clearState)
    })

    it('should wait re-enabling the debugger if it is in the middle of being disabled', async function () {
      await addProbe()
      sessionMock.post.resetHistory()

      await Promise.all([
        breakpoints.removeBreakpoint({ id: 'probe-1' }),
        addProbe({ id: 'probe-2', where: { sourceFile: 'test2.js', lines: ['20'] } }),
      ])

      sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.disable')
      sinon.assert.calledWith(sessionMock.post.secondCall, 'Runtime.evaluate', {
        expression: removeProbeExpression('probe-1', 0),
      })
      sinon.assert.calledWith(sessionMock.post.thirdCall, 'Debugger.enable')
      sinon.assert.calledWith(sessionMock.post.getCall(3), 'Debugger.setBreakpoint')
      sinon.assert.callCount(sessionMock.post, 4)
    })

    it('should not disable the debugger if a new probe is in the process of being added', async function () {
      await addProbe()

      sessionMock.post.resetHistory()

      await Promise.all([
        addProbe({ id: 'probe-2', where: { sourceFile: 'test2.js', lines: ['20'] } }),
        breakpoints.removeBreakpoint({ id: 'probe-1' }),
      ])

      sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.setBreakpoint')
      sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.removeBreakpoint')
      sinon.assert.calledWith(sessionMock.post.thirdCall, 'Runtime.evaluate', {
        expression: removeProbeExpression('probe-1', 0),
      })
      sinon.assert.calledThrice(sessionMock.post)
    })

    it('should log and continue if removing a probe from the runtime sampler fails', async function () {
      await addProbe()
      sessionMock.post.resetHistory()
      logMock.error.resetHistory()

      const cause = new Error('runtime failure')
      sessionMock.post.callsFake((method, { location } = {}) => {
        if (method === 'Runtime.evaluate') {
          return Promise.reject(cause)
        }
        if (method === 'Debugger.setBreakpoint') {
          return Promise.resolve({
            breakpointId: `bp-${location.scriptId}:${location.lineNumber}:${location.columnNumber}`,
          })
        }
        return Promise.resolve({})
      })

      await breakpoints.removeBreakpoint({ id: 'probe-1' })

      sinon.assert.calledWith(
        logMock.error,
        '[debugger:devtools_client] Error removing probe %s from sampler',
        'probe-1',
        cause
      )
      sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.disable')
    })

    describe('update breakpoint when removing one of multiple probes at the same location', function () {
      it('no conditions', async function () {
        await addProbe()
        await addProbe({ id: 'probe-2' })
        sessionMock.post.resetHistory()

        await breakpoints.removeBreakpoint({ id: 'probe-1' })

        sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.removeBreakpoint', { breakpointId })
        sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.setBreakpoint', {
          location: {
            scriptId: 'script-1',
            lineNumber: 9,
            columnNumber: 0,
          },
          condition: compileBreakpointCondition([
            { id: 'probe-2', samplingIndex: 1, nsBetweenSampling: 200000n, budget },
          ]),
        })
        sinon.assert.calledWith(sessionMock.post.thirdCall, 'Runtime.evaluate', {
          expression: removeProbeExpression('probe-1', 0),
        })
        sinon.assert.calledThrice(sessionMock.post)
      })

      it('mixed: removed probe with no condition', async function () {
        await addProbe()
        await addProbe({
          id: 'probe-2',
          when: {
            json: { eq: [{ ref: 'foo' }, 42] },
            dsl: 'foo = 42',
          },
        })
        sessionMock.post.resetHistory()

        await breakpoints.removeBreakpoint({ id: 'probe-1' })

        sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.removeBreakpoint', { breakpointId })
        sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.setBreakpoint', {
          location: {
            scriptId: 'script-1',
            lineNumber: 9,
            columnNumber: 0,
          },
          condition: compileBreakpointCondition([
            { id: 'probe-2', samplingIndex: 1, nsBetweenSampling: 200000n, condition: '(foo) === (42)', budget },
          ]),
        })
        sinon.assert.calledWith(sessionMock.post.thirdCall, 'Runtime.evaluate', {
          expression: removeProbeExpression('probe-1', 0),
        })
        sinon.assert.calledThrice(sessionMock.post)
      })

      it('mixed: removed probe with condition', async function () {
        await addProbe({
          when: {
            json: { eq: [{ ref: 'foo' }, 42] },
            dsl: 'foo = 42',
          },
        })
        await addProbe({ id: 'probe-2' })
        sessionMock.post.resetHistory()

        await breakpoints.removeBreakpoint({ id: 'probe-1' })

        sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.removeBreakpoint', { breakpointId })
        sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.setBreakpoint', {
          location: {
            scriptId: 'script-1',
            lineNumber: 9,
            columnNumber: 0,
          },
          condition: compileBreakpointCondition([
            { id: 'probe-2', samplingIndex: 1, nsBetweenSampling: 200000n, budget },
          ]),
        })
        sinon.assert.calledWith(sessionMock.post.thirdCall, 'Runtime.evaluate', {
          expression: removeProbeExpression('probe-1', 0),
        })
        sinon.assert.calledThrice(sessionMock.post)
      })

      it('all conditions', async function () {
        await addProbe({
          when: {
            json: { eq: [{ ref: 'foo' }, 42] },
            dsl: 'foo = 42',
          },
        })
        await addProbe({
          id: 'probe-2',
          when: {
            json: { eq: [{ ref: 'foo' }, 43] },
            dsl: 'foo = 43',
          },
        })
        sessionMock.post.resetHistory()

        await breakpoints.removeBreakpoint({ id: 'probe-1' })

        sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.removeBreakpoint', { breakpointId })
        sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.setBreakpoint', {
          location: {
            scriptId: 'script-1',
            lineNumber: 9,
            columnNumber: 0,
          },
          condition: compileBreakpointCondition([
            { id: 'probe-2', samplingIndex: 1, nsBetweenSampling: 200000n, condition: '(foo) === (43)', budget },
          ]),
        })
        sinon.assert.calledWith(sessionMock.post.thirdCall, 'Runtime.evaluate', {
          expression: removeProbeExpression('probe-1', 0),
        })
        sinon.assert.calledThrice(sessionMock.post)
      })

      it('should use the new breakpoint id after updating conditions', async function () {
        let nextBreakpointId = 0
        sessionMock.post.callsFake((method, { location } = {}) => {
          if (method === 'Debugger.setBreakpoint') {
            nextBreakpointId += 1
            return Promise.resolve({
              breakpointId: `bp-${nextBreakpointId}`,
            })
          }
          return Promise.resolve({})
        })

        await addProbe({
          when: {
            json: { eq: [{ ref: 'foo' }, 42] },
            dsl: 'foo = 42',
          },
        })
        await addProbe({
          id: 'probe-2',
          when: {
            json: { eq: [{ ref: 'foo' }, 43] },
            dsl: 'foo = 43',
          },
        })
        sessionMock.post.resetHistory()

        await breakpoints.removeBreakpoint({ id: 'probe-1' })

        sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.removeBreakpoint', { breakpointId: 'bp-2' })
        sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.setBreakpoint', {
          location: {
            scriptId: 'script-1',
            lineNumber: 9,
            columnNumber: 0,
          },
          condition: compileBreakpointCondition([
            { id: 'probe-2', samplingIndex: 1, nsBetweenSampling: 200000n, condition: '(foo) === (43)', budget },
          ]),
        })
        sinon.assert.calledWith(sessionMock.post.thirdCall, 'Runtime.evaluate', {
          expression: removeProbeExpression('probe-1', 0),
        })
        sinon.assert.calledThrice(sessionMock.post)
      })

      it('should wrap errors when removing the existing breakpoint fails', async function () {
        await addProbe()
        await addProbe({ id: 'probe-2' })
        sessionMock.post.resetHistory()

        const cause = new Error('inspector failure')
        sessionMock.post.callsFake((method, { location } = {}) => {
          if (method === 'Debugger.removeBreakpoint') {
            return Promise.reject(cause)
          }
          if (method === 'Debugger.setBreakpoint') {
            return Promise.resolve({
              breakpointId: `bp-${location.scriptId}:${location.lineNumber}:${location.columnNumber}`,
            })
          }
          return Promise.resolve({})
        })

        await assert.rejects(
          breakpoints.removeBreakpoint({ id: 'probe-1' }),
          (err) => {
            assert(err instanceof Error)
            assert.strictEqual(err.message, 'Error replacing breakpoint at script-1:10:0')
            assert.strictEqual(err.cause, cause)
            return true
          }
        )
      })

      it('should wrap errors when setting the replacement breakpoint fails', async function () {
        await addProbe()
        await addProbe({ id: 'probe-2' })
        sessionMock.post.resetHistory()

        const cause = new Error('inspector failure')
        sessionMock.post.callsFake((method) => {
          if (method === 'Debugger.setBreakpoint') {
            return Promise.reject(cause)
          }
          return Promise.resolve({})
        })

        await assert.rejects(
          breakpoints.removeBreakpoint({ id: 'probe-1' }),
          (err) => {
            assert(err instanceof Error)
            assert.strictEqual(err.message, 'Error setting breakpoint at script-1:10:0')
            assert.strictEqual(err.cause, cause)
            return true
          }
        )
      })
    })

    it('should wrap errors when removing a breakpoint fails', async function () {
      await addProbe()
      await addProbe({ id: 'probe-2', where: { sourceFile: 'test2.js', lines: ['20'] } })
      sessionMock.post.resetHistory()

      const cause = new Error('inspector failure')
      sessionMock.post.callsFake((method, { location } = {}) => {
        if (method === 'Debugger.removeBreakpoint') {
          return Promise.reject(cause)
        }
        if (method === 'Debugger.setBreakpoint') {
          return Promise.resolve({
            breakpointId: `bp-${location.scriptId}:${location.lineNumber}:${location.columnNumber}`,
          })
        }
        return Promise.resolve({})
      })

      await assert.rejects(
        breakpoints.removeBreakpoint({ id: 'probe-1' }),
        (err) => {
          assert(err instanceof Error)
          assert.strictEqual(err.message, 'Error removing breakpoint for probe probe-1')
          assert.strictEqual(err.cause, cause)
          return true
        }
      )
    })

    it('should throw error if debugger not started', async function () {
      await breakpoints.removeBreakpoint({ id: 'probe-1' })
        .then(() => {
          throw new Error('Should not resolve')
        })
        .catch((err) => {
          assert.ok(err instanceof SafeError)
          assert.strictEqual(err.message, 'Cannot remove probe probe-1: Debugger not started')
        })
    })

    it('should throw error if probe is unknown', async function () {
      await addProbe()
      await breakpoints.removeBreakpoint({ id: 'unknown-probe' })
        .then(() => {
          throw new Error('Should not resolve')
        })
        .catch((err) => {
          assert.ok(err instanceof SafeError)
          assert.strictEqual(err.message, 'Unknown probe id: unknown-probe')
        })
    })
  })

  describe('modifyBreakpoint', function () {
    it('should re-add the probe when it is the only active probe', async function () {
      await addProbe()
      sessionMock.post.resetHistory()

      // Generate updated config for probe-1
      const probe = genProbeConfig({
        version: 2,
        when: {
          json: { eq: [{ ref: 'foo' }, 42] },
          dsl: 'foo = 42',
        },
      })
      await breakpoints.modifyBreakpoint(probe)

      sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.disable')
      sinon.assert.calledWith(sessionMock.post.secondCall, 'Runtime.evaluate', {
        expression: removeProbeExpression('probe-1', 0),
      })
      sinon.assert.calledWith(sessionMock.post.thirdCall, 'Debugger.enable')
      sinon.assert.calledWith(sessionMock.post.getCall(3), 'Debugger.setBreakpoint', {
        location: {
          scriptId: 'script-1',
          lineNumber: 9,
          columnNumber: 0,
        },
        condition: compileBreakpointCondition([
          { id: 'probe-1', samplingIndex: 1, nsBetweenSampling: 200000n, condition: '(foo) === (42)', budget },
        ]),
      })
      sinon.assert.callCount(sessionMock.post, 4)
    })

    it('should re-add the probe when there are other active probes', async function () {
      await addProbe()
      await addProbe({ id: 'probe-2', version: 2, where: { sourceFile: 'test2.js', lines: ['20'] } })
      sessionMock.post.resetHistory()

      // Generate updated config for probe-1
      const probe = genProbeConfig({
        version: 2,
        when: {
          json: { eq: [{ ref: 'foo' }, 42] },
          dsl: 'foo = 42',
        },
      })
      await breakpoints.modifyBreakpoint(probe)

      sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.removeBreakpoint', { breakpointId })
      sinon.assert.calledWith(sessionMock.post.secondCall, 'Runtime.evaluate', {
        expression: removeProbeExpression('probe-1', 0),
      })
      sinon.assert.calledWith(sessionMock.post.thirdCall, 'Debugger.setBreakpoint', {
        location: {
          scriptId: 'script-1',
          lineNumber: 9,
          columnNumber: 0,
        },
        condition: compileBreakpointCondition([
          { id: 'probe-1', samplingIndex: 2, nsBetweenSampling: 200000n, condition: '(foo) === (42)', budget },
        ]),
      })
      sinon.assert.calledThrice(sessionMock.post)
    })

    it('should discard a remotely supplied compiledCaptureExpressions', async function () {
      await addProbe()

      const overrides = { version: 2, compiledCaptureExpressions: suppliedCompiledCaptureExpressions() }
      await breakpoints.modifyBreakpoint(genProbeConfig(overrides))

      assert.strictEqual(getInstalledProbe().compiledCaptureExpressions, undefined)
    })
  })

  describe('refreshBreakpoints', function () {
    it('should rebuild the breakpoint condition from the current state of the probes at the location',
      async function () {
        await addProbe({ captureSnapshot: true })
        await addProbe({ id: 'probe-2', where: { sourceFile: 'test2.js', lines: ['20'] } })
        const probe = stateMock.breakpointToProbes.get(breakpointId)?.get('probe-1')
        const otherProbe = stateMock.breakpointToProbes.get('bp-script-1:19:0')?.get('probe-2')
        assert(probe !== undefined && otherProbe !== undefined)
        sessionMock.post.resetHistory()

        // What the pause handler does when it permanently disables capture for the probe
        probe.captureSnapshot = false

        await breakpoints.refreshBreakpoints([probe])

        sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.removeBreakpoint', { breakpointId })
        sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.setBreakpoint', {
          location: {
            scriptId: 'script-1',
            lineNumber: 9,
            columnNumber: 0,
          },
          condition: compileBreakpointCondition([
            { id: 'probe-1', samplingIndex: 0, nsBetweenSampling: 1000000000n, captureSnapshot: false, budget },
          ]),
        })
        sinon.assert.calledTwice(sessionMock.post)

        assert.strictEqual(stateMock.probeToLocation.get('probe-1'), 'script-1:10:0')
        assert.strictEqual(stateMock.breakpointToProbes.get(breakpointId)?.get('probe-1'), probe)
        assert.strictEqual(stateMock.breakpointToProbes.get('bp-script-1:19:0')?.get('probe-2'), otherProbe,
          'should leave the other locations alone')
      })

    it('should rebuild the condition at every location the probes are spread over', async function () {
      await addProbe({ captureSnapshot: true })
      await addProbe({ id: 'probe-2', captureSnapshot: true, where: { sourceFile: 'test.js', lines: ['20'] } })
      const probe = stateMock.breakpointToProbes.get(breakpointId)?.get('probe-1')
      const otherProbe = stateMock.breakpointToProbes.get('bp-script-1:19:0')?.get('probe-2')
      assert(probe !== undefined && otherProbe !== undefined)
      sessionMock.post.resetHistory()

      // Probes at separate locations end up disabled by the same pause when their breakpoints snapped together, and
      // a single fatal capture error then leaves every one of those locations stale. Which lines they asked for does
      // not matter here, only that they resolve to different breakpoints.
      probe.captureSnapshot = false
      otherProbe.captureSnapshot = false

      await breakpoints.refreshBreakpoints([probe, otherProbe])

      sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.removeBreakpoint', { breakpointId })
      sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.setBreakpoint', {
        location: { scriptId: 'script-1', lineNumber: 9, columnNumber: 0 },
        condition: compileBreakpointCondition([
          { id: 'probe-1', samplingIndex: 0, nsBetweenSampling: 1000000000n, captureSnapshot: false, budget },
        ]),
      })
      sinon.assert.calledWith(sessionMock.post.thirdCall, 'Debugger.removeBreakpoint', {
        breakpointId: 'bp-script-1:19:0',
      })
      sinon.assert.calledWith(sessionMock.post.getCall(3), 'Debugger.setBreakpoint', {
        location: { scriptId: 'script-1', lineNumber: 19, columnNumber: 0 },
        condition: compileBreakpointCondition([
          { id: 'probe-2', samplingIndex: 1, nsBetweenSampling: 1000000000n, captureSnapshot: false, budget },
        ]),
      })
      sinon.assert.callCount(sessionMock.post, 4)
    })

    it('should only rebuild the condition once for probes sharing a location', async function () {
      await addProbe({ captureSnapshot: true })
      await addProbe({ id: 'probe-2', captureSnapshot: true })
      const probesAtLocation = stateMock.breakpointToProbes.get(breakpointId)
      const probe = probesAtLocation?.get('probe-1')
      const otherProbe = probesAtLocation?.get('probe-2')
      assert(probe !== undefined && otherProbe !== undefined)
      sessionMock.post.resetHistory()

      probe.captureSnapshot = false
      otherProbe.captureSnapshot = false

      await breakpoints.refreshBreakpoints([probe, otherProbe])

      sinon.assert.calledWith(sessionMock.post.firstCall, 'Debugger.removeBreakpoint', { breakpointId })
      sinon.assert.calledWith(sessionMock.post.secondCall, 'Debugger.setBreakpoint', {
        location: { scriptId: 'script-1', lineNumber: 9, columnNumber: 0 },
        condition: compileBreakpointCondition([
          { id: 'probe-1', samplingIndex: 0, nsBetweenSampling: 1000000000n, captureSnapshot: false, budget },
          { id: 'probe-2', samplingIndex: 1, nsBetweenSampling: 1000000000n, captureSnapshot: false, budget },
        ]),
      })
      sinon.assert.calledTwice(sessionMock.post)
    })

    it('should ignore a probe that has been removed in the meantime', async function () {
      await addProbe()
      await breakpoints.removeBreakpoint({ id: 'probe-1' })
      sessionMock.post.resetHistory()

      await breakpoints.refreshBreakpoints([{ id: 'probe-1' }])

      sinon.assert.notCalled(sessionMock.post)
    })

    it('should ignore a probe when the debugger is not started', async function () {
      await breakpoints.refreshBreakpoints([{ id: 'probe-1' }])

      sinon.assert.notCalled(sessionMock.post)
    })

    it('should keep refreshing the remaining locations when one of them fails', async function () {
      await addProbe({ captureSnapshot: true })
      await addProbe({ id: 'probe-2', captureSnapshot: true, where: { sourceFile: 'test.js', lines: ['20'] } })
      const probe = stateMock.breakpointToProbes.get(breakpointId)?.get('probe-1')
      const otherProbe = stateMock.breakpointToProbes.get('bp-script-1:19:0')?.get('probe-2')
      assert(probe !== undefined && otherProbe !== undefined)
      sessionMock.post.resetHistory()

      probe.captureSnapshot = false
      otherProbe.captureSnapshot = false

      const cause = new Error('inspector failure')
      sessionMock.post.callsFake((method, { location } = {}) => {
        if (method === 'Debugger.setBreakpoint') {
          return location.lineNumber === 9
            ? Promise.reject(cause)
            : Promise.resolve({
              breakpointId: `bp-${location.scriptId}:${location.lineNumber}:${location.columnNumber}`,
            })
        }
        return Promise.resolve({})
      })

      await assert.rejects(
        breakpoints.refreshBreakpoints([probe, otherProbe]),
        (err) => {
          assert(err instanceof Error)
          assert.strictEqual(err.message, 'Error setting breakpoint at script-1:10:0')
          assert.strictEqual(err.cause, cause)
          return true
        }
      )

      // The failure at the first location must not leave the second one with its stale condition
      sinon.assert.calledWith(sessionMock.post, 'Debugger.setBreakpoint', {
        location: { scriptId: 'script-1', lineNumber: 19, columnNumber: 0 },
        condition: compileBreakpointCondition([
          { id: 'probe-2', samplingIndex: 1, nsBetweenSampling: 1000000000n, captureSnapshot: false, budget },
        ]),
      })
      assert.strictEqual(stateMock.breakpointToProbes.get('bp-script-1:19:0')?.get('probe-2'), otherProbe)
    })

    it('should report every location that failed', async function () {
      await addProbe({ captureSnapshot: true })
      await addProbe({ id: 'probe-2', captureSnapshot: true, where: { sourceFile: 'test.js', lines: ['20'] } })
      const probe = stateMock.breakpointToProbes.get(breakpointId)?.get('probe-1')
      const otherProbe = stateMock.breakpointToProbes.get('bp-script-1:19:0')?.get('probe-2')
      assert(probe !== undefined && otherProbe !== undefined)
      sessionMock.post.resetHistory()

      const cause = new Error('inspector failure')
      sessionMock.post.callsFake((method) => {
        if (method === 'Debugger.setBreakpoint') return Promise.reject(cause)
        return Promise.resolve({})
      })

      await assert.rejects(
        breakpoints.refreshBreakpoints([probe, otherProbe]),
        (err) => {
          assert(err instanceof AggregateError)
          assert.deepStrictEqual(err.errors.map(({ message }) => message), [
            'Error setting breakpoint at script-1:10:0',
            'Error setting breakpoint at script-1:20:0',
          ])
          return true
        }
      )
    })

    it('should wrap errors when setting the replacement breakpoint fails', async function () {
      await addProbe()
      sessionMock.post.resetHistory()

      const cause = new Error('inspector failure')
      sessionMock.post.callsFake((method) => {
        if (method === 'Debugger.setBreakpoint') {
          return Promise.reject(cause)
        }
        return Promise.resolve({})
      })

      await assert.rejects(
        breakpoints.refreshBreakpoints([{ id: 'probe-1' }]),
        (err) => {
          assert(err instanceof Error)
          assert.strictEqual(err.message, 'Error setting breakpoint at script-1:10:0')
          assert.strictEqual(err.cause, cause)
          return true
        }
      )
    })
  })

  describe('re-evaluation', function () {
    it('should log errors from async probe re-evaluation', async function () {
      await addProbe()
      logMock.error.resetHistory()

      const cause = new Error('script lookup failure')
      stateMock.findScriptFromPartialPath.throws(cause)

      scriptLoadingStabilizedCallback()
      await Promise.resolve()

      sinon.assert.calledWith(
        logMock.error,
        '[debugger:devtools_client] Error re-evaluating probe %s',
        'probe-1',
        cause
      )
    })
  })

  /**
   * Add a generated probe.
   *
   * @param {object} [probe] - Probe config overrides.
   */
  async function addProbe (probe) {
    await breakpoints.addBreakpoint(genProbeConfig(probe))
  }

  /**
   * Get a probe stored at the default breakpoint location.
   *
   * @param {string} [id] - The probe id. Defaults to `probe-1`.
   */
  function getInstalledProbe (id = 'probe-1') {
    const probesAtLocation = stateMock.breakpointToProbes.get(breakpointId)
    assert.ok(probesAtLocation, `could not find probes at location ${breakpointId}`)

    const probe = probesAtLocation.get(id)
    assert.ok(probe, `could not find probe ${id}`)

    return probe
  }
})

function suppliedCompiledCaptureExpressions () {
  return [{
    name: 'x',
    expression: 'globalThis.__pwned = true',
    limits: { maxReferenceDepth: 0, maxCollectionSize: 1, maxFieldCount: 1, maxLength: 16 },
  }]
}

/**
 * Generate a probe config
 *
 * @param {object} [config] Optional configuration object.
 * @param {string} [config.id] The probe ID. Defaults to `probe-1`.
 * @param {number} [config.version] The probe version. Defaults to 1.
 * @param {object} [config.where] The location information. Defaults to a test file on line 10.
 * @param {object} [config.when] The condition for the probe.
 *   { json: { eq: [{ ref: 'foo' }, 42] }, dsl: 'foo = 42' } by default.
 * @returns {{ id: string; version: number; where: object; when?: object; }}
 */
function genProbeConfig ({ id, version, where, when, ...rest } = {}) {
  /** @type {{ id: string; version: number; where: object; when?: object; [key: string]: unknown }} */
  const probe = {
    id: id || 'probe-1',
    version: version || 1,
    where: where || { sourceFile: 'test.js', lines: ['10'] },
    // The remote config handler validates the budget, and resolves its defaults, before the probe is added
    budget: DEFAULT_BUDGET,
    ...rest,
  }
  if (when !== undefined) probe.when = when
  return probe
}

/**
 * Build the runtime sampler cleanup expression.
 *
 * @param {string} id - The probe id.
 * @param {number} samplingIndex - The probe sampling index.
 */
function removeProbeExpression (id, samplingIndex) {
  return 'globalThis[Symbol.for("dd-trace")]?.[Symbol.for("dd-trace.debugger.probeSampler")]' +
    `?.remove(${JSON.stringify(id)}, ${samplingIndex})`
}
