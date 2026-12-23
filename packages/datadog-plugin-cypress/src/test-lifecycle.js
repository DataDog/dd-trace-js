'use strict'

/**
 * @typedef {{
 *   mustFail?: boolean, noAutoRetry?: boolean, pending?: boolean, testSourceLine?: number, testSourceColumn?: number
 * }} Annotations
 * @typedef {{ testId?: string, testName: string, annotations?: Annotations }} Runnable
 * @typedef {Runnable & {
 *   skipReason?: 'pending' | 'tia' | 'disabled',
 *   active?: import('../../dd-trace/src/opentracing/span'),
 *   attempts: object[]
 * }} TestRecord
 * @typedef {{ title: string[], state?: string, displayError?: string, duration?: number, attempts?: object[] }} Result
 */

// The browser identifies a runnable by ID, including its retries. Cypress's public
// spec results omit IDs but retain declaration order for tests with the same title.
class TestLifecycle {
  /** @type {Map<string, TestRecord>} */
  #byId = new Map()
  /** @type {Map<string, { tests: TestRecord[], next: number }>} */
  #byName = new Map()

  /** @param {Array<Runnable & Annotations>} declarations */
  declare (declarations) {
    for (const declaration of declarations) {
      const test = this.#byId.get(declaration.testId) || this.#add(declaration)
      test.annotations = declaration
      if (declaration.pending && !test.skipReason && !test.active && !test.attempts.length) test.skipReason = 'pending'
    }
  }

  /** @param {Runnable} runnable */
  get (runnable) {
    // Older support files may not send IDs or declarations.
    return runnable.testId == null
      ? this.#byName.get(runnable.testName)?.tests[0]
      : this.#byId.get(runnable.testId)
  }

  /** @param {Runnable} runnable */
  getOrCreate (runnable) {
    return this.get(runnable) || this.#add(runnable)
  }

  /** @param {Runnable} runnable */
  #add ({ testId, testName, annotations }) {
    let group = this.#byName.get(testName)
    if (!group) {
      group = { tests: [], next: 0 }
      this.#byName.set(testName, group)
    }

    const test = { testId, testName, annotations, attempts: [] }
    group.tests.push(test)
    if (testId != null) this.#byId.set(testId, test)
    return test
  }

  /**
   * @param {Result[]} results
   * @yields {{ test: TestRecord, result: Partial<Result> }} Each test with its authoritative Cypress result.
   */
  * reconcile (results) {
    for (const result of results) {
      const testName = result.title.join(' ')
      const group = this.#byName.get(testName)
      const test = group && group.tests[group.next++]
      yield { test: test || { testName, attempts: [] }, result }
    }

    // A truncated result must not strand spans, but a filtered-out declaration
    // with no execution or skip decision must not produce a synthetic test.
    for (const { tests, next } of this.#byName.values()) {
      for (let i = next; i < tests.length; i++) {
        const test = tests[i]
        if (test.active || test.attempts.length || (test.skipReason && test.skipReason !== 'pending')) {
          yield { test, result: {} }
        }
      }
    }
  }
}

module.exports = TestLifecycle
