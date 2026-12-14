'use strict'

const assert = require('node:assert/strict')

const {
  ClientRequestInterceptor,
} = require('@mswjs/interceptors/lib/interceptors/ClientRequest')

const request = require('dd-trace/packages/dd-trace/src/ci-visibility/exporters/request')

const interceptor = new ClientRequestInterceptor()
let intercepted = false

interceptor.on('request', interceptedRequest => {
  intercepted = true
  interceptedRequest.respondWith({
    status: 200,
    body: 'OK',
  })
})
interceptor.apply()

let completed = false
process.once('exit', () => {
  assert.strictEqual(completed, true, 'The exporter request did not complete')
})

request(Buffer.from(''), {
  url: new URL('https://intake.example/path'),
  method: 'POST',
  headers: {
    'DD-API-KEY': 'test-api-key',
  },
  retry: false,
}, (error) => {
  completed = true
  try {
    // The test proxy refuses the tunnel, so reaching it proves the request bypassed the interceptor.
    assert.strictEqual(error?.status, 502)
    assert.strictEqual(intercepted, false)
  } finally {
    interceptor.dispose()
  }
})
