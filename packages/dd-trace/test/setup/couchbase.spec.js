'use strict'

const assert = require('node:assert/strict')

const { describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

describe('Couchbase service readiness', () => {
  for (const count of [0, 1]) {
    it(`accepts a successful query returning ${count} documents`, async () => {
      const request = sinon.stub().resolves({ data: { status: 'success', results: [count] } })
      const waitForCouchbase = proxyquire('./services/couchbase', {
        '../helpers/http-client': request,
      })

      await waitForCouchbase()

      sinon.assert.calledOnce(request)
    })
  }

  for (const data of [
    { status: 'errors', results: [0], errors: [{ code: 12008 }] },
    { status: 'fatal', results: [0], errors: [{ code: 12008 }] },
    { status: 'success', results: [] },
  ]) {
    it(`retries status ${data.status} with results ${JSON.stringify(data.results)}`, async () => {
      let attempt
      let reportRetry
      const retried = new Promise(resolve => { reportRetry = resolve })
      const retry = sinon.stub().callsFake(() => {
        reportRetry('retry')
        return true
      })
      const operation = {
        /** @param {(currentAttempt: number) => void} runAttempt */
        attempt: runAttempt => {
          attempt = runAttempt
          runAttempt(1)
        },
        retry,
      }
      const request = sinon.stub()
      request.onFirstCall().resolves({ data })
      request.onSecondCall().resolves({ data: { status: 'success', results: [0] } })
      const waitForCouchbase = proxyquire('./services/couchbase', {
        '../operation': sinon.stub().returns(operation),
        '../helpers/http-client': request,
      })

      const ready = waitForCouchbase()
      const outcome = await Promise.race([ready.then(() => 'ready'), retried])
      assert.equal(outcome, 'retry')
      sinon.assert.calledOnce(retry)

      attempt(2)
      await ready

      sinon.assert.calledTwice(request)
    })
  }
})
