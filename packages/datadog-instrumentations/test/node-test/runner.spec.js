'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')

const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

describe('node:test runner', () => {
  let host
  let log
  let suite
  let FakeTest

  beforeEach(() => {
    log = { debug: sinon.spy(), warn: sinon.spy(), error: sinon.spy() }
    suite = {
      configuration: { testSuite: 'suite.js', testSuiteAbsolutePath: '/suite.js' },
      onExecution: sinon.spy(),
    }
    host = {
      prepare: sinon.stub(),
      getSuite: sinon.stub().returns(suite),
      onDeclaration: sinon.stub(),
      runFileTest: sinon.stub().callsFake((test, run) => run()),
      finishRoot: sinon.stub().callsFake((root, postRun) => postRun()),
    }

    // The parts of the internal class that decide how a test runs.
    FakeTest = class FakeTest {
      constructor (name, parent, fn) {
        Object.assign(this, {
          abortController: new AbortController(),
          activeSubtests: 0,
          diagnostics: [],
          endTime: null,
          error: null,
          fn,
          hooks: { beforeEach: [] },
          isTodo: false,
          name,
          parent,
          passed: false,
          pendingSubtests: [],
          readySubtests: new Map(),
          reporter: parent?.reporter ?? Object.assign(new EventEmitter(), { end () {} }),
          signal: undefined,
          skipped: false,
          startTime: null,
          subtests: [],
          waitingOn: 0,
        })
        this.root = parent?.root ?? this
        this.runs = 0
        this.postRuns = 0
      }

      async run () {
        this.runs++
        this.startTime = 1n
        if (this.parent) this.parent.activeSubtests++
        try {
          await this.fn()
          this.passed = true
        } catch (error) {
          this.error = error
        }
        this.postRun()
      }

      postRun () {
        this.endTime = 2n
        if (this.parent) this.parent.activeSubtests--
        if (this.subtests.some(subtest => !subtest.passed && !subtest.isTodo)) this.passed = false
        this.postRuns++
      }

      createHook () {}
      createSubtest () {}
      getRunArgs () {}
      isClearToSend () { return true }
      start () {}
    }

    proxyquire('../../src/node-test/runner', { '../../../dd-trace/src/log': log })
      .patchTestPrototype(FakeTest.prototype, host)
  })

  function createTest (fn = () => {}) {
    return new FakeTest('test', new FakeTest('<root>', null), fn)
  }

  it('reports the tests that it runs', async () => {
    const test = createTest()
    await test.run()

    assert.equal(test.passed, true)
    assert.equal(test.parent.activeSubtests, 0)
    sinon.assert.calledOnceWithMatch(suite.onExecution, { testName: 'test', status: 'pass', finalStatus: 'pass' })
  })

  it('retries a test without telling its parent', async () => {
    suite.configuration.isFlakyTestRetriesEnabled = true
    suite.configuration.flakyTestRetriesCount = 3
    let runs = 0
    const test = createTest(() => {
      if (runs++ < 2) throw new Error('flaky')
    })
    await test.run()

    assert.equal(runs, 3)
    assert.equal(test.passed, true)
    assert.equal(test.parent.activeSubtests, 0)
    assert.deepEqual(
      suite.onExecution.args.map(([{ status, finalStatus }]) => [status, finalStatus]),
      [['fail', undefined], ['fail', undefined], ['pass', 'pass']]
    )
  })

  it('does not touch tests with a shape that it does not know', async () => {
    const test = createTest()
    delete test.readySubtests
    await test.run()
    await test.run()

    assert.equal(test.runs, 2)
    sinon.assert.notCalled(host.prepare)
    sinon.assert.notCalled(suite.onExecution)
    sinon.assert.calledOnce(log.warn)
  })

  it('runs the test when its suite can not be used', async () => {
    host.getSuite.throws(new Error('broken suite'))
    const test = createTest()
    await test.run()

    assert.equal(test.runs, 1)
    assert.equal(test.passed, true)
    sinon.assert.calledOnce(log.error)
  })

  it('runs the test when the backend sends unexpected known tests', async () => {
    suite.configuration.knownTests = { unexpected: true }
    const test = createTest()
    await test.run()

    assert.equal(test.passed, true)
    sinon.assert.calledOnce(log.error)
  })

  it('finishes the test when reporting it fails', async () => {
    suite.onExecution = sinon.stub().throws(new Error('broken report'))
    const test = createTest()
    await test.run()

    assert.equal(test.passed, true)
    assert.equal(test.parent.activeSubtests, 0)
    sinon.assert.calledOnce(log.error)
  })

  it('runs a file when it can not be instrumented', async () => {
    class FileTest extends FakeTest {}
    host.runFileTest = sinon.stub().rejects(new Error('broken session'))
    const fn = sinon.spy()
    const test = new FileTest('file.js', new FakeTest('<root>', null), fn)
    await test.run()

    sinon.assert.calledOnce(fn)
    assert.equal(test.passed, true)
    sinon.assert.calledOnce(log.error)
  })

  it('does not run a file twice when finishing it fails', async () => {
    class FileTest extends FakeTest {}
    host.runFileTest = async (test, run) => {
      await run()
      throw new Error('broken session')
    }
    const fn = sinon.spy()
    await new FileTest('file.js', new FakeTest('<root>', null), fn).run()

    sinon.assert.calledOnce(fn)
    sinon.assert.calledOnce(log.error)
  })
})
