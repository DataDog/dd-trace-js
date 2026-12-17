'use strict'

const RetryOperation = require('../operation')
const httpRequest = require('../helpers/http-client')

function waitForCouchbase () {
  return new Promise((resolve, reject) => {
    const operation = new RetryOperation('couchbase')
    const n1qlEndpoint = 'http://127.0.0.1:8093/query/service'

    operation.attempt(currentAttempt => {
      httpRequest({
        method: 'POST',
        url: n1qlEndpoint,
        data: {
          statement: 'SELECT RAW COUNT(*) FROM `datadog-test` USE KEYS "dd-trace-readiness"',
        },
        auth: {
          username: 'Administrator',
          password: 'password',
        },
      })
        .then(response => {
          if (response.data.status !== 'success' || !response.data.results?.length) {
            const err = new Error('datadog-test keyspace not ready')
            if (!operation.retry(err)) reject(err)
          } else {
            resolve()
          }
        })
        .catch(err => {
          if (operation.retry(err)) return
          reject(err)
        })
    })
  })
}

module.exports = waitForCouchbase
