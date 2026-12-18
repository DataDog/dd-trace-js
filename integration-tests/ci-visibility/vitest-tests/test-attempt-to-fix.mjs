import { afterEach, beforeEach, describe, test, expect } from 'vitest'

let numAttempt = 0

describe('attempt to fix tests', () => {
  beforeEach(() => {
    if (process.env.LOG_ATF_HOOKS) {
      // eslint-disable-next-line no-console
      console.log('ATF_BEFORE_EACH')
    }
  })

  afterEach(() => {
    if (process.env.LOG_ATF_HOOKS) {
      // eslint-disable-next-line no-console
      console.log('ATF_AFTER_EACH')
    }
    if (process.env.FAIL_AFTER_EACH) {
      throw new Error('afterEach hook failed')
    }
  })

  test('can attempt to fix a test', () => {
    // eslint-disable-next-line no-console
    console.log('I am running') // to check if this is being run
    if (process.env.SHOULD_ALWAYS_PASS) {
      expect(1 + 2).to.equal(3)
    } else if (process.env.SHOULD_FAIL_SOMETIMES) {
      // We need the last attempt to fail for the exit code to be 1
      if (numAttempt++ % 2 === 1) {
        expect(1 + 2).to.equal(4)
      } else {
        expect(1 + 2).to.equal(3)
      }
    } else if (process.env.SHOULD_FAIL_FIRST_ONLY) {
      // First attempt fails, all retries pass. Exit code must still be 1
      // for plain ATF tests (not quarantined/disabled).
      if (numAttempt++ === 0) {
        expect(1 + 2).to.equal(4)
      } else {
        expect(1 + 2).to.equal(3)
      }
    } else {
      expect(1 + 2).to.equal(4)
    }
  })
})
