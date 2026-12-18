'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createContext, runInContext } = require('node:vm')

const Mocha = require('mocha')

/**
 * Loads Cypress browser support hooks against a real Mocha Runner/Suite so
 * suite.eachTest() reflects the exact membership Cypress observes during hooks.
 *
 * @param {{ attemptToFixRetries?: number, attemptToFixTests?: Record<string, boolean> }} [options]
 */
function createCypressAtfHarness ({ attemptToFixRetries = 2, attemptToFixTests = {} } = {}) {
  const supportPath = require.resolve('../../../datadog-plugin-cypress/src/support.mjs')
  const source = fs.readFileSync(supportPath, 'utf8')
    .replace(/^export default function initializeBrowserSupport/m, 'function initializeBrowserSupport')

  const rootSuite = new Mocha.Suite('', new Mocha.Context(), true)
  rootSuite.file = 'cypress/e2e/spec.cy.js'
  const runner = new Mocha.Runner(rootSuite, { delay: false })
  const cypressEvents = new Map()
  const testManagementTests = {}
  for (const [name, enabled] of Object.entries(attemptToFixTests)) {
    if (enabled) {
      testManagementTests[name] = { properties: { attempt_to_fix: true } }
    }
  }

  const context = createContext({
    Event: class FakeEvent {
      constructor (type) { this.type = type }
    },
    Cypress: {
      _: { isEqual: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
      config: key => (key === 'testIsolation' ? true : 0),
      spec: { absolute: '/repo/cypress/e2e/spec.cy.js' },
      mocha: {
        getRootSuite: () => rootSuite,
        getRunner: () => runner,
      },
      Commands: { add () {}, overwrite () {} },
      on (event, fn) {
        const list = cypressEvents.get(event) || []
        list.push(fn)
        cypressEvents.set(event, list)
      },
    },
    cy: {
      task (name) {
        if (name === 'dd:testSuiteStart') {
          return {
            then (onFulfilled) {
              onFulfilled({
                isTestManagementEnabled: true,
                isTestIsolationEnabled: true,
                testManagementAttemptToFixRetries: attemptToFixRetries,
                testManagementTests,
                isTextTerminal: true,
              })
              return this
            },
          }
        }
        return {
          then (onFulfilled) {
            onFulfilled({})
            return this
          },
        }
      },
      wait () {},
    },
    before: fn => { rootSuite.beforeAll(fn) },
    after: () => {},
    beforeEach: () => {},
    afterEach: () => {},
    window: { addEventListener () {} },
    console,
    Date,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Symbol,
    Promise,
    Error,
    Number,
    Boolean,
    Object,
    Array,
    Math,
    JSON,
    String,
  })

  runInContext(`${source}\ninitializeBrowserSupport();`, context)
  return { rootSuite, runner }
}

/**
 * Returns the last test visible to Cypress via rootSuite.eachTest().
 *
 * @param {import('mocha').Suite} rootSuite
 */
function getLastVisibleTest (rootSuite) {
  let lastTest
  rootSuite.eachTest((test) => {
    lastTest = test
  })
  return lastTest
}

describe('Cypress Attempt to Fix runner queue', () => {
  it('keeps pending siblings visible to suite.eachTest() and removes canceled clones on failure', async () => {
    const { rootSuite, runner } = createCypressAtfHarness({
      attemptToFixRetries: 2,
      attemptToFixTests: { 'atf test': true },
    })

    const observed = []
    let atfExecutions = 0
    rootSuite.addTest(new Mocha.Test('ordinary test', () => {}))
    rootSuite.addTest(new Mocha.Test('atf test', () => {
      atfExecutions++
      throw new Error('atf failed on first attempt')
    }))

    // Mirror Cypress's afterEach/test-end check that uses suite.eachTest() to detect the last test.
    rootSuite.afterEach(function () {
      const current = this.currentTest
      observed.push({
        title: current.title,
        isLastVisible: getLastVisibleTest(rootSuite) === current,
        visibleTitles: Array.from(rootSuite.tests, t => t.title),
      })
    })

    await new Promise(resolve => runner.run(() => resolve()))

    assert.strictEqual(atfExecutions, 1)
    assert.deepStrictEqual(observed, [
      {
        title: 'ordinary test',
        isLastVisible: false,
        visibleTitles: ['ordinary test', 'atf test'],
      },
      {
        title: 'atf test',
        isLastVisible: true,
        visibleTitles: ['ordinary test', 'atf test'],
      },
    ])
  })

  it('keeps next ATF clone visible while passing attempts run and stops retries on first failure', async () => {
    const { rootSuite, runner } = createCypressAtfHarness({
      attemptToFixRetries: 2,
      attemptToFixTests: { 'flaky atf test': true },
    })

    const observed = []
    let atfExecutions = 0
    rootSuite.addTest(new Mocha.Test('first ordinary', () => {}))
    rootSuite.addTest(new Mocha.Test('flaky atf test', () => {
      atfExecutions++
      if (atfExecutions === 2) {
        throw new Error('failed on retry 1')
      }
    }))
    rootSuite.addTest(new Mocha.Test('last ordinary', () => {}))

    rootSuite.afterEach(function () {
      const current = this.currentTest
      observed.push({
        title: current.title,
        state: current.state,
        isLastVisible: getLastVisibleTest(rootSuite) === current,
      })
    })

    await new Promise(resolve => runner.run(() => resolve()))

    assert.strictEqual(atfExecutions, 2)
    assert.deepStrictEqual(observed, [
      { title: 'first ordinary', state: 'passed', isLastVisible: false },
      { title: 'flaky atf test', state: 'passed', isLastVisible: false },
      { title: 'flaky atf test', state: 'failed', isLastVisible: false },
      { title: 'last ordinary', state: 'passed', isLastVisible: true },
    ])
  })

  it('treats only the final passing ATF retry as the last test when ATF is last in suite', async () => {
    const { rootSuite, runner } = createCypressAtfHarness({
      attemptToFixRetries: 2,
      attemptToFixTests: { 'passing atf test': true },
    })

    const observed = []
    let atfExecutions = 0
    rootSuite.addTest(new Mocha.Test('ordinary test', () => {}))
    rootSuite.addTest(new Mocha.Test('passing atf test', () => {
      atfExecutions++
    }))

    rootSuite.afterEach(function () {
      const current = this.currentTest
      observed.push({
        title: current.title,
        isLastVisible: getLastVisibleTest(rootSuite) === current,
      })
    })

    await new Promise(resolve => runner.run(() => resolve()))

    assert.strictEqual(atfExecutions, 3)
    assert.deepStrictEqual(observed, [
      { title: 'ordinary test', isLastVisible: false },
      { title: 'passing atf test', isLastVisible: false },
      { title: 'passing atf test', isLastVisible: false },
      { title: 'passing atf test', isLastVisible: true },
    ])
  })
})
